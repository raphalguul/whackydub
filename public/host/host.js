/* ── State ─────────────────────────────────────────── */

let socket;
let roomCode = null;
let hostToken = null;
let isHost = false;
let players = [];
let playerName = '';
let currentScreen = null;
let availableClips = [];
function loadSavedPacks() {
  try {
    const raw = JSON.parse(localStorage.getItem('wd-selected-packs') || '[]');
    if (!Array.isArray(raw)) return [];
    let migrated = false;
    const result = raw.map(id => {
      if (typeof id === 'string' && /^\d+$/.test(id)) {
        migrated = true;
        return `ws:${id}`;
      }
      return id;
    });
    if (migrated) {
      localStorage.setItem('wd-selected-packs', JSON.stringify(result));
    }
    return result;
  } catch { return []; }
}
let selectedPacks = new Set(loadSavedPacks());
let allPacks = [];
let playbackQueue = [];
let playbackQueues = {}; // per-round: { '1': [...], '2': [...] }
let playbackIndex = -1;
let isVotingPlayback = false;
let audioCtx = null;
let currentDubTimings = [];
let gameStateCache = null;
let clipHistory = []; // persistent play history (survives restarts/reinstalls) — host-only
let dubTimerInterval = null;
let playerPackAssignments = {}; // playerId -> [packId, ...]
let waitingOnSteam = new Set();
let watchingForRemoval = new Set();
// When each Steam wait started, so a card can never keep the hourglass (or the
// "Removing..." shroud) forever if Steam never delivers the change. Waiting
// cards are pointer-events:none, so without a deadline a failed subscription
// leaves the pack permanently unclickable.
const STEAM_WAIT_TIMEOUT_MS = 10 * 60 * 1000;
let _installStartedAt = new Map();
let _removalStartedAt = new Map();
let _actionPackId = null;
let _steamPollTimer = null;
let _refreshPacksPromise = null;
let _packUiBound = false;
let scoreboardCountdown = null;
let isPaused = false;
let recordingSource = null;
let playbackControlsTimeout = null;
let playbackRAF = null;
let playbackAutoTimer = null;
let playbackGeneration = 0;
let playbackLoadTimeout = null;
let playbackCanPlayHandler = null;
const recordingBufferCache = new Map(); // recordingPath -> Promise<AudioBuffer|null>

let wakeLock = null;
let wakeLockFallback = null;

let keepaliveInterval = null;

document.addEventListener('contextmenu', e => e.preventDefault());

// Host playback (same-video mode)
let hostVideo = null;
let hostVideoPlayCount = 0;
let hostVideoReplayCount = 2;
let hostDubTimings = [];
let hostSubtitleSegments = [];
let hostPlaybackRafId = null;
let hostPlaybackRafLoop = null;
let hostPlaybackControlsTimeout = null;
let hostAutoStartTimeout = null;
let hostPlaybackControlsInitialized = false;
let hostReplayCountdownTimer = null;

function cancelHostReplayCountdown() {
  if (hostReplayCountdownTimer) {
    clearInterval(hostReplayCountdownTimer);
    hostReplayCountdownTimer = null;
  }
  const countdownEl = document.getElementById('host-playback-countdown');
  if (countdownEl) countdownEl.style.display = 'none';
  const hv = document.getElementById('host-video');
  if (hv) hv.classList.remove('loading');
}

function stopHostVideoPlayback() {
  cancelHostReplayCountdown();
  if (hostAutoStartTimeout) { clearTimeout(hostAutoStartTimeout); hostAutoStartTimeout = null; }
  if (hostPlaybackRafId) { cancelAnimationFrame(hostPlaybackRafId); hostPlaybackRafId = null; }
  hostPlaybackRafLoop = null;
  const hv = document.getElementById('host-video');
  if (hv) {
    hv.pause();
    PlaybackEngine.cancelScheduledMuting(hv);
  }
  document.getElementById('host-playback-section').classList.remove('active');
}

function cleanupAllHostPlayback(opts = {}) {
  if (!opts.keepSfx) {
    stopWinnerSong();
    stopAwardSfxSources();
  }
  if (!opts.keepMusic) stopCurrentMusic();
  stopHostVideoPlayback();
  const hv = document.getElementById('host-video');
  if (hv) {
    hv.removeAttribute('src');
    PlaybackEngine.cancelScheduledMuting(hv);
  }
  hostVideo = null;
  hostDubTimings = [];
  hostSubtitleSegments = [];

  if (playbackAutoTimer) { clearTimeout(playbackAutoTimer); playbackAutoTimer = null; }
  if (playbackLoadTimeout) { clearTimeout(playbackLoadTimeout); playbackLoadTimeout = null; }
  cancelPlaybackCountdown();
  if (playbackRAF) cancelAnimationFrame(playbackRAF);
  if (playbackCanPlayHandler) {
    const video = document.getElementById('playback-video');
    if (video) video.removeEventListener('canplay', playbackCanPlayHandler);
    playbackCanPlayHandler = null;
  }
  playbackGeneration++;
  if (recordingSource) {
    try { recordingSource.stop(); } catch (e) {}
    recordingSource = null;
  }
  const pv = document.getElementById('playback-video');
  if (pv) {
    pv.pause();
    pv.removeAttribute('src');
    PlaybackEngine.cancelScheduledMuting(pv);
  }
  if (audioCtx && audioCtx.state !== 'closed') {
    audioCtx.suspend().catch(() => {});
  }
  // audioCtx intentionally not nulled — MediaElementSourceNode is permanently bound to the <video>
  currentDubTimings = [];
  isVotingPlayback = false;
  isPaused = false;

  clearTimeout(playbackControlsTimeout);
  document.removeEventListener('mousemove', onPlaybackActivity);
  document.removeEventListener('keydown', onPlaybackActivity);
  document.removeEventListener('mousedown', onPlaybackActivity);
  window.removeEventListener('blur', onPlaybackBlur);
}

/* ── Helpers ────────────────────────────────────────── */

function updateRoomCodeDisplay() {
  const els = document.querySelectorAll('[id$="-room-code"]');
  els.forEach(el => { el.textContent = roomCode ? `Room Code: ${roomCode}` : ''; });
  const topCode = document.getElementById('top-bar-room-code');
  if (topCode) topCode.textContent = roomCode || '';
}

function updatePauseButtons(isPaused) {
  const text = isPaused ? '▶ Resume' : '⏸ Pause';
  const pauseBtn = document.getElementById('pause-game-btn');
  const playbackBtn = document.getElementById('playback-pause-btn');
  if (pauseBtn) pauseBtn.textContent = text;
  if (playbackBtn) playbackBtn.textContent = text;
}

/* ── In-page dialogs ──────────────────────────────────────────
 * Do not use native alert()/confirm() in this window: the host runs in a
 * fullscreen BrowserWindow, and a native JS dialog leaves it without OS
 * keyboard focus — clicks still land but no keystroke reaches the page and
 * no input can take focus. These Promise equivalents keep it in-page and
 * restore focus to the invoking element on close, which native dialogs do
 * for free.
 */
let wdDialogOpen = false;

function wdDialog({ title, message, okText = 'OK', cancelText = 'Cancel', showCancel = false }) {
  const overlay = document.getElementById('wd-dialog-overlay');
  if (!overlay) return Promise.resolve(false);
  if (wdDialogOpen) return Promise.resolve(false);

  wdDialogOpen = true;
  const titleEl = document.getElementById('wd-dialog-title');
  const msgEl = document.getElementById('wd-dialog-message');
  const okBtn = document.getElementById('wd-dialog-ok');
  const cancelBtn = document.getElementById('wd-dialog-cancel');
  const returnFocusTo = document.activeElement;

  titleEl.textContent = title || '';
  msgEl.textContent = message || '';
  msgEl.style.display = message ? '' : 'none';
  okBtn.textContent = okText;
  cancelBtn.textContent = cancelText;
  cancelBtn.style.display = showCancel ? '' : 'none';
  overlay.style.display = 'flex';

  return new Promise((resolve) => {
    let settled = false;
    const close = (value) => {
      if (settled) return;
      settled = true;
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      overlay.removeEventListener('click', onBackdrop);
      window.removeEventListener('keydown', onKey, true);
      overlay.style.display = 'none';
      wdDialogOpen = false;
      if (returnFocusTo && returnFocusTo.isConnected && typeof returnFocusTo.focus === 'function') {
        returnFocusTo.focus();
      }
      resolve(value);
    };
    const onOk = () => close(showCancel ? true : undefined);
    const onCancel = () => close(false);
    const onBackdrop = (e) => { if (e.target === overlay) close(false); };
    // Capture phase so page shortcuts (e.g. the Space pause handler) cannot fire
    // through the dialog. stopPropagation only — no preventDefault on Enter/Space,
    // so the focused button still activates.
    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); close(false); }
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    overlay.addEventListener('click', onBackdrop);
    window.addEventListener('keydown', onKey, true);
    okBtn.focus();
  });
}

function wdAlert(message, title = 'Notice') {
  return wdDialog({ title, message, showCancel: false });
}

function wdConfirm(message, title = 'Are you sure?') {
  return wdDialog({ title, message, showCancel: true });
}

const PLAYBACK_CONTROLS_DELAY = 3000;

function showPlaybackControls() {
  const bar = document.getElementById('recording-playback-controls');
  const progress = document.getElementById('playback-progress');
  if (bar) bar.classList.remove('playback-controls-hidden');
  if (progress) progress.classList.remove('playback-controls-hidden');
  clearTimeout(playbackControlsTimeout);
  playbackControlsTimeout = setTimeout(hidePlaybackControls, PLAYBACK_CONTROLS_DELAY);
}

function hidePlaybackControls() {
  const bar = document.getElementById('recording-playback-controls');
  const progress = document.getElementById('playback-progress');
  if (bar) bar.classList.add('playback-controls-hidden');
  if (progress) progress.classList.add('playback-controls-hidden');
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

/* ── Screen Management ────────────────────────────── */

function showScreen(id) {
  currentScreen = id;
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  const el = document.getElementById(id);
  if (el) el.classList.add('active');
  syncInGameMenu();
  if (id === 'screen-lobby') {
    document.documentElement.classList.add('show-scrollbar');
    document.body.style.overflow = 'auto';
    // The Steam install watcher is paused while the host is out of the lobby
    // (a mid-game rescan is undesirable), but a pack subscribed to before/during
    // the game must still be detected when they come back — otherwise its
    // hourglass card stays waiting forever.
    startSteamPoll();
  } else {
    document.documentElement.classList.remove('show-scrollbar');
    document.body.style.overflow = 'hidden';
    window.scrollTo(0, 0);
    stopSteamPoll();
  }
  // Auto-update prompts are queued by the main process while a game is live;
  // this is what lets them flush once the dashboard is back on the create
  // screen. Players' browsers have no electronAPI, hence the optional calls.
  window.electronAPI?.setGameActive?.(id !== 'screen-create');
}

/* ── Socket ────────────────────────────────────────── */

let socketHandlersRegistered = false;

function connect() {
  if (socket && !socket.connected) socket.connect();
}

socket = io({
  reconnection: true,
  reconnectionDelay: 1000,
  reconnectionAttempts: 10,
});

// The host secret gates destructive host actions (create/reset/shutdown). It is
// fetched from the host origin only (port 3001); remote players cannot reach it.
let hostSecret = null;
async function ensureHostSecret() {
  if (hostSecret) return hostSecret;
  try {
    const res = await fetch('/api/host-secret', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      hostSecret = data?.secret || null;
    }
  } catch {}
  return hostSecret;
}
ensureHostSecret().catch(() => {});

if (!socketHandlersRegistered) {
  socketHandlersRegistered = true;

  socket.on('connect', () => {
    startKeepalive();
    // The server generates a fresh secret each boot; refresh after a reconnect.
    hostSecret = null;
    ensureHostSecret().catch(() => {});
    if (roomCode) {
      if (isHost && hostToken) {
        socket.emit('reconnect-host', { roomCode, token: hostToken }, (res) => {
          if (res?.error) {
            hostToken = null;
            isHost = false;
            roomCode = null;
            gameStateCache = null;
            document.getElementById('game-phase').textContent = '';
            document.getElementById('game-round').textContent = '';
            showScreen('screen-create');
          } else {
            if (res.customEmojiMap) window.customEmojiMap = res.customEmojiMap;
            gameStateCache = res.gameState;
            players = res.gameState.players || [];
            if (res.phase === 'dub') {
              showScreen('screen-game');
              renderGamePlayers(res.gameState);
              showGameControls('dub');
              if (dubTimerInterval) clearInterval(dubTimerInterval);
              if (res.remaining > 0) {
                let remaining = res.remaining;
                const timerEl = document.getElementById('game-timer');
                timerEl.textContent = `${remaining}s`;
                dubTimerInterval = setInterval(() => {
                  remaining--;
                  if (remaining >= 0) {
                    timerEl.textContent = `${remaining}s`;
                  } else {
                    clearInterval(dubTimerInterval);
                    timerEl.textContent = 'Time up';
                  }
                }, 1000);
              } else {
                document.getElementById('game-timer').textContent = 'No limit';
              }
              if (res.paused) {
                isPaused = true;
                document.getElementById('paused-overlay').style.display = 'flex';
                updatePauseButtons(true);
                if (dubTimerInterval) { clearInterval(dubTimerInterval); dubTimerInterval = null; }
                document.getElementById('game-timer').textContent = `${Math.ceil(res.remaining)}s (paused)`;
              }
              document.getElementById('pause-game-btn').style.display = 'inline-block';
              document.getElementById('game-round').textContent = `Round ${res.gameState.currentRound} / ${res.gameState.totalRounds}`;
              document.getElementById('game-phase').innerHTML = emojiToImg('🎤 Dub Phase');
              if (!res.waitingForHost) playHostMusic('dub');
            } else if (res.phase === 'playback' || res.phase === 'voting') {
              if (res.playbackQueue) {
                const currentRound = res.gameState.currentRound;
                playbackQueues[currentRound] = res.playbackQueue.map(item => ({
                  playerId: item.playerId,
                  playerName: item.playerName,
                  clipId: item.clipId,
                  clipName: item.clipName,
                  videoUrl: item.videoUrl,
                  metaUrl: item.metaUrl,
                  recordingPath: item.recordingPath,
                  transcriptSegments: item.transcriptSegments,
                  subtitleSegments: item.subtitleSegments,
                  dubTimings: item.dubTimings,
                }));
                setRoundPlayback(currentRound);
              }
              if (res.phase === 'voting') {
                isVotingPlayback = true;
                showScreen('screen-playback');
                document.getElementById('pause-game-btn').style.display = 'inline-block';
                document.getElementById('game-phase').innerHTML = emojiToImg('🗳 Voting Phase');
                document.getElementById('game-round').textContent = `Round ${res.gameState.currentRound || '?'} / ${res.gameState.totalRounds || '?'}`;
                const votingStatus = document.getElementById('playback-voting-status');
                votingStatus.style.display = 'flex';
                document.getElementById('playback-end-voting-btn').style.display = 'inline-block';
                document.getElementById('playback-end-game-btn').style.display = 'inline-block';
                document.getElementById('playback-progress').textContent = 'Voting is open — replay clips below';
                document.addEventListener('mousemove', onPlaybackActivity, { passive: true });
                document.addEventListener('keydown', onPlaybackActivity);
                document.addEventListener('mousedown', onPlaybackActivity);
                window.addEventListener('blur', onPlaybackBlur);
                if (voteTimerInterval) clearInterval(voteTimerInterval);
                if (res.voteRemaining > 0) {
                  let remaining = res.voteRemaining;
                  document.getElementById('playback-voting-timer').textContent = `${remaining}s • ${res.submittedCount}/${res.totalVoters} voted`;
                  voteTimerInterval = setInterval(() => {
                    remaining--;
                    if (remaining >= 0) {
                      const currentText = document.getElementById('playback-voting-timer').textContent;
                      const tallyMatch = currentText.match(/•\s*(.*)$/);
                      document.getElementById('playback-voting-timer').textContent = tallyMatch
                        ? `${remaining}s • ${tallyMatch[1]}`
                        : `${remaining}s`;
                    } else {
                      clearInterval(voteTimerInterval);
                      voteTimerInterval = null;
                      document.getElementById('playback-voting-timer').textContent = 'Time up';
                    }
                  }, 1000);
                } else {
                  document.getElementById('playback-voting-timer').textContent = 'No limit';
                }
                showGameControls('voting');
                playHostMusic('voting');
              } else {
                showScreen('screen-playback');
                document.getElementById('pause-game-btn').style.display = 'inline-block';
                startHostPlayback();
              }
            } else if (res.phase === 'results' || res.phase === 'gameOver') {
              if (res.phase === 'results') playHostMusic('voting');
              if (res.phase === 'gameOver') playHostMusic('end');
              showRoundResults(res.results, res.gameState, res.votingSkipped);
              showScreen('screen-results');
              document.getElementById('pause-game-btn').style.display = 'inline-block';
              if (res.gameState.currentRound < res.gameState.totalRounds && !res.votingSkipped) {
                startScoreboardCountdown();
              }
            } else if (res.phase === 'awards') {
              clearAwardsTimeout();
              clearScoreboardCountdown();
              clearFinalScoreboardCountdown();
              showAwardsOnHost(res.awards, res.soundEffects);
              showScreen('screen-awards');
            } else {
              renderLobby(res.gameState);
              playHostMusic('lobby');
            }
          }
        });
      } else {
        socket.emit('get-game-state', { roomCode }, (res) => {
          if (!res?.exists) {
            roomCode = null;
            isHost = false;
            gameStateCache = null;
            document.getElementById('game-phase').textContent = '';
            document.getElementById('game-round').textContent = '';
            showScreen('screen-create');
          }
        });
      }
    }
  });

  socket.on('game-created', ({ roomCode: rc, hostToken: ht, gameState, clipPlayHistory: history, customEmojiMap }) => {
    if (customEmojiMap) window.customEmojiMap = customEmojiMap;
    shutdownAllAudio();
    roomCode = rc;
    hostToken = ht || null;
    isHost = true;
    if (Array.isArray(history)) clipHistory = history;
    gameStateCache = gameState;
    players = gameState.players || [];
    document.getElementById('room-code-display').textContent = rc;
    updateRoomCodeDisplay();
    loadPacks();
    renderLobby(gameState);
    document.getElementById('game-phase').textContent = '';
    document.getElementById('game-round').textContent = '';
    showScreen('screen-lobby');
    requestWakeLock();
    playHostMusic('lobby');
  });

  socket.on('lobby-update', (gameState) => {
    if (gameState.customEmojiMap) window.customEmojiMap = gameState.customEmojiMap;
    gameStateCache = gameState;
    renderLobby(gameState);
    refreshPlayersModalIfOpen();
  });

  socket.on('workshop-name-updated', ({ id, name, creator }) => {
    const el = document.querySelector(`.pack-card[data-pid="${id}"]`);
    if (el) {
      const nameEl = el.querySelector('.pack-name');
      if (nameEl) {
        nameEl.textContent = esc(name);
        if (creator) nameEl.title = `Created by ${esc(creator)}`;
      }
    }
  });

  socket.on('recording-submitted', ({ playerId }) => {
    const card = document.querySelector(`.game-player-card[data-pid="${playerId}"]`);
    if (card) {
      card.classList.add('submitted');
      card.querySelector('.gp-status').innerHTML = emojiToImg('✅ Submitted');
      card.querySelector('.gp-status').className = 'gp-status done';
    }
  });

  socket.on('player-recording-skipped', ({ playerId }) => {
    const card = document.querySelector(`.game-player-card[data-pid="${playerId}"]`);
    if (card) {
      card.classList.add('skipped');
      card.querySelector('.gp-status').innerHTML = emojiToImg('⏭ Skipped');
      card.querySelector('.gp-status').className = 'gp-status';
    }
  });

  socket.on('playback-started', ({ gameState }) => {
    if (dubTimerInterval) clearInterval(dubTimerInterval);
    transitionTo(() => {
      showScreen('screen-playback');
      document.getElementById('pause-game-btn').style.display = 'inline-block';
    }, { backstop: shutdownAllAudio });
  });

let voteTimerInterval = null;
  let liveVotes = [];

  function writeTallyText(count, total, noun) {
    const tallyText = `${count}/${total} ${noun}`;
    const timerEl = document.getElementById('game-timer');
    const timerMatch = timerEl.textContent.match(/^(\d+)s/);
    timerEl.textContent = timerMatch ? `${timerMatch[1]}s • ${tallyText}` : tallyText;
    if (isVotingPlayback) {
      const pTimerEl = document.getElementById('playback-voting-timer');
      const pMatch = pTimerEl.textContent.match(/^(\d+)s/);
      pTimerEl.textContent = pMatch ? `${pMatch[1]}s • ${tallyText}` : tallyText;
      document.getElementById('playback-voting-tally').textContent = tallyText;
    }
  }

  // Drops the vote badges and the "N/M voted" counter. The "N/M submitted" counter is
  // driven by vote-submitted and is not gated by the live tally, so it is left alone.
  function resetLiveTally() {
    liveVotes = [];
    document.querySelectorAll('.gp-status').forEach(statusEl => {
      if (!statusEl.querySelector('.gp-vote-badge')) return;
      statusEl.innerHTML = esc(statusEl.dataset.voteBaseText || '');
      statusEl.className = 'gp-status';
    });
    const strip = id => {
      const el = document.getElementById(id);
      if (el) el.textContent = el.textContent.replace(/\s*•\s*\d+\/\d+ voted$/, '');
    };
    strip('game-timer');
    strip('playback-voting-timer');
    const pTally = document.getElementById('playback-voting-tally');
    if (pTally) pTally.textContent = '';
  }

  socket.on('voting-open', ({ timer, gameState }) => {
    gameStateCache = gameState;
    isVotingPlayback = false;
    resetLiveTally();

    document.getElementById('game-phase').innerHTML = emojiToImg('🗳 Voting Phase');

    if (voteTimerInterval) clearInterval(voteTimerInterval);
    if (timer > 0) {
      let remaining = timer;
      document.getElementById('game-timer').textContent = `${remaining}s`;
      voteTimerInterval = setInterval(() => {
        remaining--;
        if (remaining >= 0) {
          const currentText = document.getElementById('game-timer').textContent;
          const tallyMatch = currentText.match(/•\s*(.*)$/);
          document.getElementById('game-timer').textContent = tallyMatch
            ? `${remaining}s • ${tallyMatch[1]}`
            : `${remaining}s`;
        } else {
          clearInterval(voteTimerInterval);
          voteTimerInterval = null;
          document.getElementById('game-timer').textContent = 'Time up';
        }
      }, 1000);
    } else {
      document.getElementById('game-timer').textContent = 'No limit';
    }

    transitionTo(() => {
      renderGamePlayers(gameState);
      showGameControls('voting');
      showScreen('screen-game');
      playHostMusic('voting');
    }, { backstop: shutdownAllAudio });
  });

  socket.on('vote-delta', ({ votesIn, total, vote }) => {
    writeTallyText(votesIn, total, 'voted');
    if (vote) {
      const idx = liveVotes.findIndex(v => v.voterId === vote.voterId);
      if (idx >= 0) {
        liveVotes[idx] = vote;
      } else {
        liveVotes.push(vote);
      }
      renderVoteStatus(liveVotes);
    }
  });

  // Full tally resent by the server when the host switches the live tally back on
  // mid-vote; replaces the cleared state rather than merging into it.
  socket.on('vote-tally', ({ votesIn, total, votes }) => {
    liveVotes = Array.isArray(votes) ? votes : [];
    writeTallyText(votesIn, total, 'voted');
    renderVoteStatus(liveVotes);
  });

  socket.on('vote-submitted', ({ voterId, submittedCount, totalCount }) => {
    writeTallyText(submittedCount, totalCount, 'submitted');
    const card = document.querySelector(`.game-player-card[data-pid="${voterId}"]`);
    if (card) {
      card.classList.add('gp-submitted');
    }
  });

function renderVoteStatus(votes) {
  // Aggregate votes by recipient
  const bestCounts = {};
  const bonusCounts = {};
  
  for (const vote of votes) {
    if (vote.bestPlayerId) {
      bestCounts[vote.bestPlayerId] = (bestCounts[vote.bestPlayerId] || 0) + 1;
    }
    if (vote.bonusPlayerId && vote.bonusType) {
      const key = vote.bonusPlayerId + ':' + vote.bonusType;
      bonusCounts[key] = (bonusCounts[key] || 0) + 1;
    }
  }
  
  const cards = document.querySelectorAll('.game-player-card');
  cards.forEach(card => {
    const playerId = card.dataset.pid;
    const statusEl = card.querySelector('.gp-status');
    if (statusEl) {
      let badges = '';
      const bestCount = bestCounts[playerId] || 0;
      if (bestCount > 0) {
        badges += '<span class="gp-vote-badge best">' + repeatEmoji('⭐', bestCount) + '</span>';
      }
      for (const [key, count] of Object.entries(bonusCounts)) {
        const [recipientId, bonusType] = key.split(':');
        if (recipientId === playerId && count > 0) {
          const emoji = getBonusEmoji(bonusType);
          badges += `<span class="gp-vote-badge bonus">${repeatEmoji(emoji, count)}</span>`;
        }
      }
      // Badges replace the status text while the tally is on; stash the original so
      // resetLiveTally() can put it back when the host switches the tally off again.
      if (statusEl.dataset.voteBaseText === undefined) {
        statusEl.dataset.voteBaseText = statusEl.textContent.trim();
      }
      statusEl.innerHTML = badges || esc(statusEl.dataset.voteBaseText);
      statusEl.className = 'gp-status' + (badges ? ' done' : '');
    }
  });
}

  socket.on('round-results', ({ results, gameState, votingSkipped }) => {
    shutdownAllAudio({ keepMusic: true });
    if (voteTimerInterval) { clearInterval(voteTimerInterval); voteTimerInterval = null; }
    // Always stop any running playback to prevent audio leak on results screen
    if (playbackAutoTimer) { clearTimeout(playbackAutoTimer); playbackAutoTimer = null; }
    cancelPlaybackCountdown();
    if (playbackRAF) { cancelAnimationFrame(playbackRAF); playbackRAF = null; }
    if (recordingSource) {
      try { recordingSource.stop(); } catch (e) {}
      recordingSource = null;
    }
  const video = document.getElementById('playback-video');
  if (video) {
    video.pause();
    PlaybackEngine.cancelScheduledMuting(video);
  }
    clearTimeout(playbackControlsTimeout);
    document.removeEventListener('mousemove', onPlaybackActivity);
    document.removeEventListener('keydown', onPlaybackActivity);
    document.removeEventListener('mousedown', onPlaybackActivity);
    window.removeEventListener('blur', onPlaybackBlur);
    if (isVotingPlayback) {
  isVotingPlayback = false;
  isPaused = false;
      hidePlaybackVotingStatus();
    }
    transitionTo(() => {
      gameStateCache = gameState;
      showRoundResults(results, gameState, votingSkipped);
      showScreen('screen-results');
      document.getElementById('pause-game-btn').style.display = 'inline-block';
      if (gameState.currentRound < gameState.totalRounds) {
        if (votingSkipped) {
          socket.emit('next-round', { roomCode });
        } else {
          startScoreboardCountdown();
        }
      }
    }, { audioFade: false });
  });

  socket.on('game-awards', ({ awards, soundEffects, gameState }) => {
    gameStateCache = gameState;
    cleanupAllHostPlayback({ keepMusic: true, keepSfx: true });
    clearAwardsTimeout();
    clearScoreboardCountdown();
    clearFinalScoreboardCountdown();
    transitionTo(() => {
      showAwardsOnHost(awards, soundEffects);
      showScreen('screen-awards');
    }, { backstop: shutdownAllAudio });
  });

  socket.on('game-over', ({ gameState, votingSkipped, winnerSong }) => {
    gameStateCache = gameState;
    cleanupAllHostPlayback({ keepMusic: true, keepSfx: true });
    clearAwardsTimeout();
    clearScoreboardCountdown();
    clearFinalScoreboardCountdown();
    releaseWakeLock();
    transitionTo(() => {
      showGameOverOnHost(gameState, votingSkipped);
      playWinnerSong(winnerSong);
      showScreen('screen-gameover');
    }, { backstop: shutdownAllAudio });
  });

  socket.on('back-to-lobby', ({ gameState }) => {
    gameStateCache = gameState;
    hideCompressionModal();
    cleanupAllHostPlayback({ keepMusic: true });
    players = gameState.players || [];
    transitionTo(() => {
      renderLobby(gameState);
      document.getElementById('pause-game-btn').style.display = 'none';
      document.getElementById('new-game-btn').style.display = 'none';
      showScreen('screen-lobby');
      playHostMusic('lobby');
    }, { backstop: shutdownAllAudio });
  });

  socket.on('player-disconnected', ({ playerId, gameState }) => {
    gameStateCache = gameState;
    const card = document.querySelector(`.game-player-card[data-pid="${playerId}"]`);
    if (card) {
      card.querySelector('.gp-status').innerHTML = emojiToImg('⚠ Disconnected');
      card.querySelector('.gp-status').className = 'gp-status disconnected';
    }
    if (gameState.state !== 'lobby') {
      renderGamePlayers(gameState);
    }
    renderLobby(gameState);
    refreshPlayersModalIfOpen();
  });

  socket.on('player-reconnected', ({ playerId, oldPlayerId, gameState }) => {
    // Player socket ID changed on reconnect — update playback queue items
    // so they still match recordingUrls/transcriptData (keyed by server-side playerId)
    for (const queue of Object.values(playbackQueues)) {
      for (const item of queue) {
        if (item.playerId === oldPlayerId) item.playerId = playerId;
      }
    }
    for (const item of playbackQueue) {
      if (item.playerId === oldPlayerId) item.playerId = playerId;
    }
    // Preserve per-player pack assignments across the socket-id change.
    // Must happen before renderLobby(), which prunes assignments for ids no longer in gameState.
    if (oldPlayerId && oldPlayerId !== playerId && playerPackAssignments[oldPlayerId]) {
      if (!playerPackAssignments[playerId]) {
        playerPackAssignments[playerId] = playerPackAssignments[oldPlayerId];
      }
      delete playerPackAssignments[oldPlayerId];
    }
    gameStateCache = gameState;
    renderGamePlayers(gameState);
    renderLobby(gameState);
    refreshPlayersModalIfOpen();
    const phaseMap = { 'dub': 'dub', 'playback': 'playback-ready', 'voting': 'voting', 'results': 'watch', 'gameOver': 'watch', 'lobby': 'watch' };
    const mappedPhase = phaseMap[gameState.state];
    if (mappedPhase) showGameControls(mappedPhase);
  });

  socket.on('player-kicked', ({ playerId, gameState }) => {
    gameStateCache = gameState;
    for (const r in playbackQueues) {
      playbackQueues[r] = (playbackQueues[r] || []).filter(item => item.playerId !== playerId);
    }
    if (playbackQueue.some(item => item.playerId === playerId)) {
      playbackQueue = playbackQueue.filter(item => item.playerId !== playerId);
      playbackIndex = -1;
    }
    const card = document.querySelector(`.game-player-card[data-pid="${playerId}"]`);
    if (card) card.remove();
    renderGamePlayers(gameState);
    refreshPlayersModalIfOpen();
  });

  socket.on('host-disconnected', () => {
    stopKeepalive();
    if (dubTimerInterval) clearInterval(dubTimerInterval);
    cleanupAllHostPlayback();
    wdAlert('You have been disconnected from the server.', 'Disconnected');
  });

  socket.on('disconnect', () => {
    stopKeepalive();
    if (dubTimerInterval) clearInterval(dubTimerInterval);
    cleanupAllHostPlayback();
    document.getElementById('pause-game-btn').style.display = 'none';
    releaseWakeLock();
    showScreen('screen-shutdown');
  });

  socket.on('game-ended', () => {
    if (dubTimerInterval) clearInterval(dubTimerInterval);
    clearScoreboardCountdown();
    clearFinalScoreboardCountdown();
    cleanupAllHostPlayback();
    releaseWakeLock();
    roomCode = null;
    isHost = false;
    gameStateCache = null;
    players = [];
    availableClips = [];
    allPacks = [];
    playerPackAssignments = {};
    playbackQueue = [];
    playbackQueues = {};
    playbackIndex = -1;
    document.getElementById('create-error').textContent = '';
    document.getElementById('room-code-display').textContent = '----';
    document.getElementById('new-game-btn').style.display = 'none';
    document.getElementById('pause-game-btn').style.display = 'none';
    const shutdownBtn = document.getElementById('shutdown-server-btn');
    if (shutdownBtn) shutdownBtn.disabled = false;
    document.getElementById('game-phase').textContent = '';
    document.getElementById('game-round').textContent = '';
    showScreen('screen-create');
  });

  socket.on('settings-updated', ({ settings }) => {
    const wasLiveTally = !!gameStateCache?.settings?.liveTally;
    if (gameStateCache) {
      gameStateCache.settings = settings;
    }
    // Switching the tally off mid-round: drop the badges/counter it already painted.
    if (wasLiveTally && !settings.liveTally) resetLiveTally();
  });

  socket.on('all-recordings-ready', ({ gameState, recordingUrls, transcriptData, subtitleSegments, skippedPlayerIds }) => {
    if (dubTimerInterval) clearInterval(dubTimerInterval);
    stopHostVideoPlayback();
    gameStateCache = gameState;
    // Store recording URLs, transcript segments, and subtitle segments on the playback queue
    const skipSet = new Set(skippedPlayerIds || []);
    for (const item of playbackQueue) {
      if (recordingUrls && recordingUrls[item.playerId]) {
        item.recordingPath = recordingUrls[item.playerId];
      }
      item.transcriptSegments = transcriptData?.[item.playerId] ?? null;
      item.subtitleSegments = subtitleSegments?.[item.playerId] ?? [];
    }
    // Filter out skipped players from the playback queue
    if (skipSet.size > 0) {
      playbackQueue = playbackQueue.filter(item => !skipSet.has(item.playerId));
      playbackIndex = -1;
    }
    document.getElementById('game-phase').innerHTML = emojiToImg('▶ Starting in 3...');
    showGameControls('playback-ready');
    preloadRecordingBuffers();
    let countdown = 3;
    const timer = setInterval(() => {
      countdown--;
      if (countdown > 0) {
        document.getElementById('game-phase').textContent = `▶ Starting in ${countdown}...`;
      } else {
        clearInterval(timer);
        transitionTo(() => {
          socket.emit('start-playback', { roomCode });
          startHostPlayback();
        }, { backstop: shutdownAllAudio });
      }
    }, 1000);
  });

  let pendingPauseRequestId = null;

  socket.on('pause-requested', ({ playerId, playerName }) => {
    pendingPauseRequestId = playerId;
    document.getElementById('pause-request-player-name').textContent = esc(playerName);
    document.getElementById('pause-request-modal').style.display = 'flex';
  });

  socket.on('game-paused', ({ remaining }) => {
    if (isVotingPlayback) {
      if (voteTimerInterval) { clearInterval(voteTimerInterval); voteTimerInterval = null; }
      if (remaining > 0) {
        document.getElementById('playback-voting-timer').textContent = `${remaining}s (paused)`;
      }
      return;
    }
    document.getElementById('paused-overlay').style.display = 'flex';
    updatePauseButtons(true);
    isPaused = true;
    if (dubTimerInterval) { clearInterval(dubTimerInterval); dubTimerInterval = null; }
    if (voteTimerInterval) { clearInterval(voteTimerInterval); voteTimerInterval = null; }
    if (remaining > 0) {
      document.getElementById('game-timer').textContent = `${remaining}s (paused)`;
    }
  });

  socket.on('game-resumed', ({ state, timer }) => {
    document.getElementById('paused-overlay').style.display = 'none';
    updatePauseButtons(false);
    isPaused = false;
    if (state === 'dub' && timer > 0) {
      if (dubTimerInterval) clearInterval(dubTimerInterval);
      let remaining = timer;
      document.getElementById('game-timer').textContent = `${remaining}s`;
      dubTimerInterval = setInterval(() => {
        remaining--;
        if (remaining >= 0) {
          document.getElementById('game-timer').textContent = `${remaining}s`;
        } else {
          clearInterval(dubTimerInterval);
          document.getElementById('game-timer').textContent = 'Time up';
        }
      }, 1000);
    } else if (state === 'voting' && timer > 0) {
      if (voteTimerInterval) clearInterval(voteTimerInterval);
      let remaining = timer;
      document.getElementById('game-timer').textContent = `${remaining}s`;
      voteTimerInterval = setInterval(() => {
        remaining--;
        if (remaining >= 0) {
          const currentText = document.getElementById('game-timer').textContent;
          const tallyMatch = currentText.match(/•\s*(.*)$/);
          document.getElementById('game-timer').textContent = tallyMatch
            ? `${remaining}s • ${tallyMatch[1]}`
            : `${remaining}s`;
        } else {
          clearInterval(voteTimerInterval);
          voteTimerInterval = null;
          document.getElementById('game-timer').textContent = 'Time up';
        }
      }, 1000);
      // Mirror to playback overlay if in voting replay mode
      if (isVotingPlayback) {
        document.getElementById('playback-voting-timer').textContent = `${timer}s`;
      }
    }
  });

  socket.on('server-shutdown', () => {
    const btn = document.getElementById('shutdown-server-btn');
    if (btn) btn.disabled = true;
    document.getElementById('pause-game-btn').style.display = 'none';
    cleanupAllHostPlayback();
    releaseWakeLock();
    showScreen('screen-shutdown');
  });

  socket.on('compression:started', ({ round, total }) => {
    showCompressionModal(round, total);
  });

  socket.on('compression:progress', ({ clipId, progress, done, total, round }) => {
    updateCompressionModal(progress, done, total);
  });

  socket.on('compression:done', ({ clipId, ratio, compressedSize }) => {
    // Progress updated via compression:progress with done/total
  });

  socket.on('compression:complete', ({ round }) => {
    hideCompressionModal();
  });

  socket.on('compression:failed', ({ round, failed }) => {
    showCompressionFailed(failed);
  });

  socket.on('compression:cancelled', () => {
    // The server always emits back-to-lobby first; that handler owns the screen
    // transition. Here we only clear the modal so a stale failed/progress event
    // can't leave the cancelled attempt visible.
    hideCompressionModal();
    document.getElementById('comp-retry-btn').style.display = 'none';
    document.getElementById('comp-status').innerHTML = '<span id="comp-done">0</span> / <span id="comp-total">0</span> clips ready';
  });

  socket.on('keepalive-ack', () => {
    // keepalive acknowledged
  });

  // Host video assigned (same-video mode)
  socket.on('host-video-assigned', (data) => {
    console.log('[host] host-video-assigned', data);
    stopHostVideoPlayback();
    hostDubTimings = data.dubTimings || [];
    hostSubtitleSegments = data.subtitleSegments || [];
    hostVideoReplayCount = data.replayCount || 2;
    hostVideoPlayCount = 0;

    transitionTo(() => {
      showScreen('screen-game');
      document.getElementById('game-round').textContent = `Round ${data.round} / ${gameStateCache?.totalRounds || '?'}`;
      document.getElementById('game-phase').innerHTML = emojiToImg('🎬 Host Playback');

      // Show host playback section
      document.getElementById('game-players').style.display = 'none';
      document.getElementById('game-controls').style.display = 'none';
      document.getElementById('host-playback-section').classList.add('active');

      // Setup host video
      hostVideo = document.getElementById('host-video');

      setupHostAudioContext();

      // Initialize host playback controls
      initHostPlaybackControls();

      let hostVideoRetryCount = 0;
      const maxHostVideoRetries = 15;
      let hostLoadTimeout;

      function retryHostVideoLoad() {
        if (hostVideoRetryCount >= maxHostVideoRetries) {
          console.error('[host] Host video failed to load after ' + maxHostVideoRetries + ' retries');
          return;
        }
        clearTimeout(hostLoadTimeout);
        hostVideoRetryCount++;
        hostVideo.src = data.videoUrl + (data.videoUrl.includes('?') ? '&' : '?') + '_t=' + Date.now();
        hostVideo.load();
        hostLoadTimeout = setTimeout(retryHostVideoLoad, 2000);
        attachHostVideoListeners();
      }

      function hostVideoErrorHandler() {
        clearTimeout(hostLoadTimeout);
        if (hostVideoRetryCount < maxHostVideoRetries) {
          setTimeout(retryHostVideoLoad, 2000);
        }
      }

      function hostVideoCanPlayHandler() {
        clearTimeout(hostLoadTimeout);
        hostVideo.play();
        scheduleHostPlaybackTransitions();
        hostPlaybackRafLoop = hostMonitorPlaybackPosition();
        hostPlaybackRafLoop();
      }

      function attachHostVideoListeners() {
        hostVideo.removeEventListener('error', hostVideoErrorHandler);
        hostVideo.removeEventListener('canplaythrough', hostVideoCanPlayHandler);
        hostVideo.addEventListener('error', hostVideoErrorHandler, { once: true });
        hostVideo.addEventListener('canplaythrough', hostVideoCanPlayHandler, { once: true });
      }

      attachHostVideoListeners();
      hostVideo.src = data.videoUrl;
      hostVideo.load();
      hostLoadTimeout = setTimeout(retryHostVideoLoad, 2000);
    }, { backstop: shutdownAllAudio });
  });

  // Dub phase with waitingForHost flag (same-video mode)
  socket.on('dub-phase', ({ timer, gameState, waitingForHost }) => {
    if (voteTimerInterval) { clearInterval(voteTimerInterval); voteTimerInterval = null; }
    clearScoreboardCountdown();
    gameStateCache = gameState;
    document.getElementById('game-round').textContent = `Round ${gameState.currentRound} / ${gameState.totalRounds}`;

    if (waitingForHost && gameState.settings.sameVideoMode) {
      document.getElementById('game-phase').innerHTML = emojiToImg('⏳ Waiting for host to start dub phase...');
      // Keep host playback section visible
      document.getElementById('game-players').style.display = 'none';
      document.getElementById('game-controls').style.display = 'none';
      document.getElementById('host-playback-section').classList.add('active');
      return;
    }

    stopHostVideoPlayback();

    if (dubTimerInterval) clearInterval(dubTimerInterval);
    let remaining = timer;
    const timerEl = document.getElementById('game-timer');
    if (timer > 0) {
      timerEl.textContent = `${remaining}s`;
      dubTimerInterval = setInterval(() => {
        remaining--;
        if (remaining >= 0) {
          timerEl.textContent = `${remaining}s`;
        } else {
          clearInterval(dubTimerInterval);
          timerEl.textContent = 'Time up';
        }
      }, 1000);
    } else {
      timerEl.textContent = 'No limit';
    }

    transitionTo(() => {
      document.getElementById('game-phase').innerHTML = emojiToImg('🎤 Dub Phase');
      setRoundPlayback(gameState.currentRound);

      // Hide host playback section, show game players
      document.getElementById('game-players').style.display = '';
      document.getElementById('game-controls').style.display = 'block';
      document.getElementById('host-playback-section').classList.remove('active');

      showScreen('screen-game');
      renderGamePlayers(gameState);
      showGameControls('dub');
      playHostMusic('dub');
    }, { backstop: shutdownAllAudio });
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && (roomCode || isHost)) {
      requestWakeLock();
    }
  });

  function startKeepalive() {
    stopKeepalive();
    keepaliveInterval = setInterval(() => {
      if (socket?.connected) {
        socket.emit('keepalive');
      }
    }, 15000);
  }
} // end if (!socketHandlersRegistered)

function stopKeepalive() {
  if (keepaliveInterval) {
    clearInterval(keepaliveInterval);
    keepaliveInterval = null;
  }
}

/* ── Create Game ──────────────────────────────────── */

// Persistent clip play history lives server-side only (never sent to players).
// The host fetches it directly from the local server to seed repetition avoidance.
function refreshClipHistory() {
  fetch('/api/clip-history')
    .then(r => r.json())
    .then(d => {
      if (d && Array.isArray(d.clips)) clipHistory = d.clips;
    })
    .catch(() => {});
}
refreshClipHistory();

const createBtn = document.getElementById('create-btn');
const createError = document.getElementById('create-error');
playerName = 'Host';

createBtn.addEventListener('click', async () => {
    createError.textContent = '';
    document.getElementById('public-name-status').textContent = '';
    players = [];
    availableClips = [];
    allPacks = [];
    playerPackAssignments = {};
    saveSettings();
    refreshClipHistory();
    if (!socket || !socket.connected) connect();
    const secret = await ensureHostSecret();
    if (!secret) {
      createError.textContent = 'Could not authenticate with the host server';
      return;
    }
    setTimeout(() => {
      socket.emit('create-game', { settings: getDefaultSettings(), secret }, (res) => {
        if (res?.roomCode) {
          roomCode = res.roomCode;
          if (Array.isArray(res.clipPlayHistory)) clipHistory = res.clipPlayHistory;
        } else if (res?.error) {
          createError.textContent = res.error;
        }
      });
    }, 300);
  });

  // Live public-name availability check (debounced)
  const publicNameInput = document.getElementById('public-host-name');
  const publicNameStatus = document.getElementById('public-name-status');
  let publicNameDebounce = null;
  publicNameInput.addEventListener('input', () => {
    clearTimeout(publicNameDebounce);
    const name = publicNameInput.value.trim();
    if (name.length < 3) {
      publicNameStatus.textContent = '';
      return;
    }
    publicNameDebounce = setTimeout(() => {
      if (socket && socket.connected) {
        socket.emit('check-public-name', { name }, (res) => {
          if (res && res.available !== undefined) {
            publicNameStatus.textContent = res.available ? '✓ Available' : '✗ Already in use';
            publicNameStatus.style.color = res.available ? 'var(--green)' : 'var(--red)';
          }
        });
      }
    }, 300);
  });

function getDefaultSettings() {
  return {
    rounds: parseInt(document.getElementById('set-rounds').value) || 3,
    recordTimer: Math.max(0, parseInt(document.getElementById('set-record-timer').value) || 0),
    voteTimer: document.getElementById('set-vote-timer').value === '' ? 20 : parseInt(document.getElementById('set-vote-timer').value),
    dubMinMs: parseInt(document.getElementById('set-dub-min').value) || 1000,
    preferredLengthMs: (parseInt(document.getElementById('set-pref-length').value) || 0) * 1000,
    liveTally: document.getElementById('set-live').checked,
    transcribeEnabled: document.getElementById('set-transcribe').checked,
    transcribeModel: document.getElementById('set-transcribe-model').value,
    transcribeUseCuda: document.getElementById('set-transcribe-cuda').checked,
    compressionEnabled: document.getElementById('set-compress-enabled').checked,
    compressionPreset: document.getElementById('set-compress-preset').value,
    compressionRetryPreset: document.getElementById('set-compress-retry-preset').value,
    compressionMaxConcurrent: parseInt(document.getElementById('set-compress-concurrent').value) || 2,
    deleteCacheOnShutdown: document.getElementById('set-delete-cache-on-shutdown').checked,
    sameVideoMode: document.getElementById('set-same-video-mode').checked,
    videoReplayCount: parseInt(document.getElementById('set-video-replay-count').value) || 2,
    waitForAudienceVotes: document.getElementById('set-wait-audience-votes').checked,
    audienceSfxEnabled: document.getElementById('set-audience-sfx').checked,
    avoidClipRepetition: document.getElementById('set-avoid-clip-repetition').checked,
    audioNormalizeEnabled: document.getElementById('set-audio-normalize').checked,
    audioTargetLufs: parseFloat(document.getElementById('set-audio-target-lufs').value) || -20,
    publicHostName: document.getElementById('public-host-name').value.trim(),
  };
}

/* ── Network Settings (Electron-aware) ─────────────── */

(function initNetworkSettings() {
  const isElectron = typeof window.electronAPI !== 'undefined';
  const section = document.getElementById('network-settings-section');
  const toggleBtn = document.getElementById('network-toggle-btn');
  const panel = document.getElementById('network-settings-panel');
  const urlInput = document.getElementById('network-public-url');
  const saveBtn = document.getElementById('network-save-url');
  const copyLinkBtn = document.getElementById('network-copy-link');
  const playerLinkEl = document.getElementById('network-player-link');
  const lanIpsEl = document.getElementById('network-lan-ips');
  const statusEl = document.getElementById('network-status');

  if (!isElectron) {
    section.style.display = 'none';
    return;
  }

  // Load saved public URL
  const savedUrl = localStorage.getItem('wd-public-url') || '';
  urlInput.value = savedUrl;
  updateNetworkStatus(savedUrl);

  toggleBtn.addEventListener('click', () => {
    const visible = panel.style.display !== 'none';
    panel.style.display = visible ? 'none' : 'block';
    toggleBtn.textContent = visible ? 'Configure' : 'Close';
    if (!visible) loadLanIPs();
  });

  saveBtn.addEventListener('click', () => {
    const url = urlInput.value.trim().replace(/\/+$/, '');
    localStorage.setItem('wd-public-url', url);
    updateNetworkStatus(url);
  });

  copyLinkBtn.addEventListener('click', () => {
    const url = playerLinkEl.textContent;
    navigator.clipboard.writeText(url).catch(() => {});
  });

  playerLinkEl.addEventListener('click', () => {
    const url = playerLinkEl.textContent;
    navigator.clipboard.writeText(url).catch(() => {});
  });

  document.getElementById('lobby-url').addEventListener('click', () => {
    const url = localStorage.getItem('wd-public-url') || '';
    if (url) navigator.clipboard.writeText(url).catch(() => {});
  });

  function updateNetworkStatus(url) {
    const lobbyUrlEl = document.getElementById('lobby-url');
    if (url) {
      statusEl.textContent = 'Online — players can connect via your public URL.';
      statusEl.style.color = '#8f8';
      copyLinkBtn.style.display = 'inline-block';
      playerLinkEl.style.display = 'block';
      playerLinkEl.textContent = url + '/player/';

      lobbyUrlEl.textContent = url.replace(/^https?:\/\//, '');
      lobbyUrlEl.className = 'lobby-url' + (url.length > 80 ? ' url-very-long' : url.length > 50 ? ' url-long' : '');
      lobbyUrlEl.style.display = '';
    } else {
      statusEl.textContent = 'Set a public URL so remote players can connect to your game.';
      statusEl.style.color = '';
      copyLinkBtn.style.display = 'none';
      playerLinkEl.style.display = 'none';

      lobbyUrlEl.textContent = '';
      lobbyUrlEl.style.display = 'none';
    }
  }

  async function loadLanIPs() {
    try {
      const ips = await window.electronAPI.getLanIPs();
      if (ips.length > 0) {
        let html = '<p style="font-size:0.78rem;color:var(--text-dim);margin:0 0 4px">LAN IPs (for local testing):</p>';
        for (const ip of ips) {
          const link = `http://${ip.address}:3000/player/`;
          html += `<div style="font-family:monospace;font-size:0.78rem;color:var(--text-dim);cursor:pointer;margin:2px 0" onclick="navigator.clipboard.writeText('${link}')" title="Click to copy">${ip.name}: ${ip.address}</div>`;
        }
        lanIpsEl.innerHTML = html;
      }
    } catch {}
  }
})();

/* ── Update Check (Electron-only, landing page only) ─ */

(function initUpdateCheck() {
  const isElectron = typeof window.electronAPI !== 'undefined';
  const section = document.getElementById('update-section');
  const btn = document.getElementById('check-update-btn');
  const statusEl = document.getElementById('update-status');

  if (!isElectron || !section || !btn || !statusEl) {
    if (section) section.style.display = 'none';
    return;
  }

  let packaged = true;

  function renderState(state) {
    if (!state) return;
    packaged = !!state.packaged;
    if (!packaged) {
      btn.disabled = true;
      btn.textContent = 'Check For Updates';
      statusEl.textContent = 'Automatic updates are available in the installed app.';
      return;
    }
    const parts = [`Version ${state.version}`];
    if (state.skippedVersion) {
      parts.push(`Skipping ${state.skippedVersion}; a newer version will prompt again.`);
    } else {
      parts.push('A check runs on startup.');
    }
    statusEl.textContent = parts.join(' · ');
  }

  function renderResult(result, state) {
    if (!result || !result.ok) {
      statusEl.textContent = (result && result.error) || 'Could not check for updates.';
      return;
    }
    if (!result.available) {
      statusEl.textContent = `Version ${state ? state.version : ''} is up to date.`;
      return;
    }
    if (result.skipped) {
      statusEl.textContent = `Version ${result.version} is available but skipped. A newer version will prompt again; click the button to install it anyway.`;
      return;
    }
    if (result.action === 'download') {
      statusEl.textContent = `Downloading version ${result.version}…`;
    } else if (result.action === 'skip') {
      statusEl.textContent = `Skipping version ${result.version}. A newer version will prompt again.`;
    } else if (result.action === 'later') {
      statusEl.textContent = `Version ${result.version} is available. You can update any time.`;
    } else if (result.deferred) {
      statusEl.textContent = `Version ${result.version} is available. The prompt will appear when you are back on this screen.`;
    } else {
      statusEl.textContent = `Version ${result.version} is available.`;
    }
  }

  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = 'Checking...';
    statusEl.textContent = '';
    try {
      const result = await window.electronAPI.checkForUpdates();
      const state = await window.electronAPI.getUpdateState();
      renderState(state);
      renderResult(result, state);
    } catch (err) {
      statusEl.textContent = (err && err.message) || 'Could not check for updates.';
    } finally {
      btn.textContent = 'Check For Updates';
      btn.disabled = !packaged;
    }
  });

  // The main process pushes state after startup checks and downloads.
  window.electronAPI.onUpdateState((state) => {
    renderState(state);
    if (state.downloading) statusEl.textContent = 'Downloading update…';
  });

  // Report the current screen so a queued update prompt can flush on load.
  // currentScreen is null until the first showScreen() — that is still the
  // create screen, so only a known non-create screen counts as "in game".
  window.electronAPI.setGameActive(!!currentScreen && currentScreen !== 'screen-create');

  window.electronAPI.getUpdateState()
    .then((state) => {
      renderState(state);
      btn.disabled = !packaged;
    })
    .catch(() => {});
})();

(function initRerunSetup() {
  const isElectron = typeof window.electronAPI !== 'undefined';
  const section = document.getElementById('setup-rerun-section');
  const btn = document.getElementById('rerun-setup-btn');
  const statusEl = document.getElementById('setup-rerun-status');

  if (!isElectron) {
    section.style.display = 'none';
    return;
  }

  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = 'Opening wizard...';
    statusEl.textContent = '';

    try {
      const result = await window.electronAPI.rerunSetupWizard();
      if (result.restarted) {
        statusEl.textContent = 'Settings saved. The app will restart shortly...';
      } else if (result.cancelled) {
        statusEl.textContent = 'Wizard was closed without saving.';
        btn.disabled = false;
        btn.textContent = 'Run Setup Wizard';
      } else {
        statusEl.textContent = 'Settings saved. Restart the app for changes to take effect.';
        btn.disabled = false;
        btn.textContent = 'Run Setup Wizard';
      }
    } catch (err) {
      statusEl.textContent = 'Could not run setup wizard.';
      btn.disabled = false;
      btn.textContent = 'Run Setup Wizard';
    }
  });
})();

function saveSettings() {
  const s = getDefaultSettings();
  localStorage.setItem('wd-host-settings', JSON.stringify({
    settingsVersion: 2,
    rounds: s.rounds,
    recordTimer: s.recordTimer,
    voteTimer: s.voteTimer,
    dubMinMs: s.dubMinMs,
    preferredLengthMs: s.preferredLengthMs / 1000,
    liveTally: s.liveTally,
    transcribeEnabled: s.transcribeEnabled,
    transcribeModel: s.transcribeModel,
    transcribeUseCuda: s.transcribeUseCuda,
    compressionEnabled: s.compressionEnabled,
    compressionPreset: s.compressionPreset,
    compressionRetryPreset: s.compressionRetryPreset,
    compressionMaxConcurrent: s.compressionMaxConcurrent,
    deleteCacheOnShutdown: s.deleteCacheOnShutdown,
    sameVideoMode: s.sameVideoMode,
    videoReplayCount: s.videoReplayCount,
    waitForAudienceVotes: s.waitForAudienceVotes,
    audienceSfxEnabled: s.audienceSfxEnabled,
    avoidClipRepetition: s.avoidClipRepetition,
    // applyPlaybackVolume setting removed (single volume slider; boost still applied via export)
    playMusicEnabled: document.getElementById('set-play-music')?.checked !== false,
    dubMusicEnabled: document.getElementById('set-dub-music')?.checked !== false,
    musicVolume: readMusicVolume('set-music-volume'),
    dubMusicVolume: readMusicVolume('set-dub-music-volume'),
    audioNormalizeEnabled: s.audioNormalizeEnabled,
    audioTargetLufs: s.audioTargetLufs,
    publicHostName: s.publicHostName,
  }));
  // settings.json (main process) is authoritative for installed Whisper
  // capabilities; keeping these two flags in sync preserves a manual CUDA-off
  // choice across restarts while letting boot reconciliation fix stale values.
  window.electronAPI?.saveSettings?.({
    transcribeEnabled: s.transcribeEnabled,
    transcribeUseCuda: s.transcribeUseCuda,
  })?.catch?.(() => {});
}

function loadSettings() {
  try {
    const data = JSON.parse(localStorage.getItem('wd-host-settings'));
    if (!data) return;
    const isLegacySettings = (data.settingsVersion ?? 0) < 2;
    if (data.rounds) document.getElementById('set-rounds').value = data.rounds;
    if (data.recordTimer >= 0) document.getElementById('set-record-timer').value = data.recordTimer;
    if (data.voteTimer !== undefined) document.getElementById('set-vote-timer').value = data.voteTimer;
    if (data.dubMinMs) document.getElementById('set-dub-min').value = data.dubMinMs;
    if (data.preferredLengthMs >= 0) document.getElementById('set-pref-length').value = data.preferredLengthMs;
    document.getElementById('set-live').checked = !!data.liveTally;
    if (data.transcribeEnabled !== undefined) document.getElementById('set-transcribe').checked = !!data.transcribeEnabled;
    if (data.transcribeModel) document.getElementById('set-transcribe-model').value = data.transcribeModel;
    if (data.transcribeUseCuda !== undefined) document.getElementById('set-transcribe-cuda').checked = !!data.transcribeUseCuda;
    if (data.compressionEnabled !== undefined) document.getElementById('set-compress-enabled').checked = !!data.compressionEnabled;
    if (data.compressionPreset) document.getElementById('set-compress-preset').value = data.compressionPreset;
    if (data.compressionRetryPreset) document.getElementById('set-compress-retry-preset').value = data.compressionRetryPreset;
    if (data.compressionMaxConcurrent) document.getElementById('set-compress-concurrent').value = data.compressionMaxConcurrent;
    if (data.deleteCacheOnShutdown !== undefined) document.getElementById('set-delete-cache-on-shutdown').checked = !!data.deleteCacheOnShutdown;
    if (data.sameVideoMode !== undefined) document.getElementById('set-same-video-mode').checked = !!data.sameVideoMode;
    if (data.videoReplayCount !== undefined) document.getElementById('set-video-replay-count').value = data.videoReplayCount;
    if (data.waitForAudienceVotes !== undefined) document.getElementById('set-wait-audience-votes').checked = !!data.waitForAudienceVotes;
    if (data.audienceSfxEnabled !== undefined) document.getElementById('set-audience-sfx').checked = !!data.audienceSfxEnabled;
    if (data.avoidClipRepetition !== undefined) document.getElementById('set-avoid-clip-repetition').checked = !!data.avoidClipRepetition;
    // legacy: applyPlaybackVolume no longer used
    if (isLegacySettings) {
      // Migration: normalize defaults ON, but a stale pre-v2 saved `false` was silently
      // skipping normalization. Force it on once; later deliberate toggles are respected.
      document.getElementById('set-audio-normalize').checked = true;
      data.settingsVersion = 2;
      data.audioNormalizeEnabled = true;
      localStorage.setItem('wd-host-settings', JSON.stringify(data));
    } else if (data.audioNormalizeEnabled !== undefined) {
      document.getElementById('set-audio-normalize').checked = !!data.audioNormalizeEnabled;
    }
    if (data.audioTargetLufs !== undefined) document.getElementById('set-audio-target-lufs').value = data.audioTargetLufs;
    if (data.publicHostName !== undefined) document.getElementById('public-host-name').value = data.publicHostName;
    if (data.playMusicEnabled !== undefined) {
      document.getElementById('set-play-music').checked = !!data.playMusicEnabled;
      playMusicEnabled = !!data.playMusicEnabled;
    }
    if (data.dubMusicEnabled !== undefined) {
      dubMusicEnabled = !!data.dubMusicEnabled;
    } else {
      dubMusicEnabled = true;
    }
    lastDubMusicSetting = dubMusicEnabled;
    if (!playMusicEnabled) dubMusicEnabled = false;
    document.getElementById('set-dub-music').checked = dubMusicEnabled;
    if (data.musicVolume !== undefined) {
      document.getElementById('set-music-volume').value = data.musicVolume;
      musicVolume = data.musicVolume;
    }
    if (data.dubMusicVolume !== undefined) {
      document.getElementById('set-dub-music-volume').value = data.dubMusicVolume;
      dubMusicVolume = data.dubMusicVolume;
    }
  } catch {}
  updatePackAssignmentUI();
}

/* ── Lobby ────────────────────────────────────────── */

function renderLobby(gameState) {
  players = gameState.players || [];
  // Clean up stale pack assignments
  const currentIds = new Set(players.map(p => p.id));
  for (const pid of Object.keys(playerPackAssignments)) {
    if (!currentIds.has(pid)) delete playerPackAssignments[pid];
  }
  document.getElementById('player-count').textContent = players.length;
  updatePackCount(); // clip budget depends on the connected player count
  const slots = document.querySelectorAll('#lobby-players .player-slot');
  slots.forEach((slot, i) => {
    const p = players[i];
    const oldKick = slot.querySelector('.kick-btn');
    if (oldKick) oldKick.remove();
    const oldPackBtn = slot.querySelector('.slot-packs');
    if (oldPackBtn) {
      const clone = oldPackBtn.cloneNode(false);
      oldPackBtn.parentNode.replaceChild(clone, oldPackBtn);
    }
    if (p) {
      slot.className = 'player-slot filled';
      slot.querySelector('.slot-emoji').innerHTML = p.emoji ? emojiToImgStr(p.emoji, 'slot-emoji-img', 24) : '';
      slot.querySelector('.slot-name').textContent = esc(p.name);
      const status = slot.querySelector('.slot-status');
      status.textContent = p.connected ? 'Connected' : 'Disconnected';
      status.className = 'slot-status ' + (p.connected ? 'connected' : 'disconnected');
      const packsEl = slot.querySelector('.slot-packs');
      setSlotPackBadge(packsEl, p.id);
      packsEl.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isSameVideoModeOn()) return;
        openSlotPackPicker(p.id, packsEl);
      });
      const kickBtn = document.createElement('button');
      kickBtn.className = 'kick-btn';
      kickBtn.textContent = 'Kick';
      kickBtn.addEventListener('click', () => {
        closeSlotPackPicker();
        socket.emit('kick-player', { roomCode, targetId: p.id });
      });
      slot.appendChild(kickBtn);
    } else {
      slot.className = 'player-slot empty';
      slot.querySelector('.slot-emoji').textContent = '';
      slot.querySelector('.slot-name').textContent = '';
      slot.querySelector('.slot-status').textContent = '';
      slot.querySelector('.slot-packs').textContent = '';
    }
  });
  updatePackAssignmentUI();
  document.getElementById('start-game-btn').disabled = players.length < 1;
  renderLobbyAudience(gameState);
  renderKickedPlayers(gameState);
}

function renderLobbyAudience(gameState) {
  const audience = gameState.audience || [];
  const section = document.getElementById('lobby-audience');
  const countEl = document.getElementById('audience-count');
  const list = document.getElementById('audience-list');
  if (audience.length === 0) {
    section.style.display = 'none';
    return;
  }
  section.style.display = 'block';
  countEl.textContent = audience.length;
  list.innerHTML = emojiToImg(audience.map(a => `
    <div class="audience-entry">
      <span class="slot-emoji">${a.emoji || ''}</span>
      <span class="slot-name">${esc(a.name)}</span>
      <span class="slot-status ${a.connected ? 'connected' : 'disconnected'}">${a.connected ? 'Connected' : 'Disconnected'}</span>
      <button class="kick-btn" data-audience-id="${a.id}">Kick</button>
    </div>
  `).join(''), 'slot-emoji', 16);
  list.querySelectorAll('.kick-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      socket.emit('kick-player', { roomCode, targetId: btn.dataset.audienceId });
    });
  });
}

function renderKickedPlayers(gameState) {
  const kicked = gameState.kickedPlayers || [];
  const section = document.getElementById('kicked-section');
  const toggle = document.getElementById('kicked-toggle');
  const list = document.getElementById('kicked-list');
  if (kicked.length === 0) {
    section.style.display = 'none';
    return;
  }
  section.style.display = 'block';
  toggle.textContent = `${kicked.length} kicked ${kicked.length === 1 ? 'player' : 'players'} ▸`;
  list.innerHTML = kicked.map(k => `
    <div class="kicked-entry">
      <span class="ke-name">${esc(k.name)}</span>
      <button class="amnesty-btn" data-uuid="${k.playerUuid}">Amnesty</button>
    </div>
  `).join('');
  list.querySelectorAll('.amnesty-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      socket.emit('amnesty-kick', { roomCode, playerUuid: btn.dataset.uuid });
    });
  });
}

/* ── Per-Player Pack Assignment ────────────────────── */

// Same Video Mode draws every round from the shared pack selection, so the
// per-player assignment UI is paused while it is on — not cleared. The badges
// stay visible (dimmed) so the host can see what is stored, but the picker can
// not be opened until the mode is switched back off.
function isSameVideoModeOn() {
  return !!document.getElementById('set-same-video-mode')?.checked;
}

function applyPackAssignmentPausedState(packsEl) {
  const paused = isSameVideoModeOn();
  packsEl.classList.toggle('paused', paused);
  if (paused) {
    packsEl.title = 'Per-player packs are paused while Same Video Mode is on';
    packsEl.setAttribute('aria-disabled', 'true');
  } else {
    packsEl.removeAttribute('title');
    packsEl.removeAttribute('aria-disabled');
  }
}

// Single source of truth for the badge: 📦<count> when a player has packs of
// their own, 🌐<count> when they fall back to the shared selection.
function setSlotPackBadge(packsEl, playerId) {
  if (!packsEl) return;
  const assigned = playerPackAssignments[playerId];
  if (assigned && assigned.length > 0) {
    packsEl.innerHTML = emojiToImg(`📦${assigned.length}`);
    packsEl.className = 'slot-packs assigned';
  } else {
    packsEl.innerHTML = emojiToImg(`🌐${selectedPacks.size}`);
    packsEl.className = 'slot-packs global';
  }
  applyPackAssignmentPausedState(packsEl);
}

// Applies the paused look to every filled slot. Also closes an already-open
// picker when the mode is switched on, so nothing can be assigned through it
// after the fact.
function updatePackAssignmentUI() {
  if (isSameVideoModeOn()) closeSlotPackPicker();
  document.querySelectorAll('#lobby-players .player-slot').forEach((slot) => {
    if (!slot.classList.contains('filled')) return;
    const packsEl = slot.querySelector('.slot-packs');
    if (packsEl) applyPackAssignmentPausedState(packsEl);
  });
}

function getPlayerPacks(playerId) {
  return (playerPackAssignments[playerId] && playerPackAssignments[playerId].length > 0)
    ? playerPackAssignments[playerId]
    : Array.from(selectedPacks);
}

function refreshSlotPackBadges() {
  const slots = document.querySelectorAll(`#lobby-players .player-slot`);
  slots.forEach((slot, i) => {
    const p = players[i];
    if (!p) return;
    setSlotPackBadge(slot.querySelector('.slot-packs'), p.id);
  });
}

function closeSlotPackPicker() {
  const el = document.getElementById('slot-pack-picker');
  if (el) el.remove();
  const backdrop = document.getElementById('slot-pack-picker-backdrop');
  if (backdrop) backdrop.remove();
}

function openSlotPackPicker(playerId, anchorEl) {
  // Same Video Mode pauses per-player assignment (assignments are kept, not
  // cleared), so the picker must not open even from a stale handler.
  if (isSameVideoModeOn()) return;
  closeSlotPackPicker();
  const player = players.find(p => p.id === playerId);

  const backdrop = document.createElement('div');
  backdrop.id = 'slot-pack-picker-backdrop';
  backdrop.addEventListener('click', closeSlotPackPicker);

  const div = document.createElement('div');
  div.id = 'slot-pack-picker';
  const current = playerPackAssignments[playerId] || [];
  const currentSet = new Set(current);
  const presetList = loadPackPresets();

  const sorted = [...allPacks.filter(p => p.installed)].sort((a, b) => a.name.localeCompare(b.name));

  div.innerHTML = `
    <div class="spp-header">
      <span>Packs for ${esc(player?.name || 'this player')}</span>
      <span class="spp-close">✖</span>
    </div>
    <div class="spp-preset-row">
      <select class="spp-preset" ${presetList.length === 0 ? 'disabled' : ''}>
        <option value="">Load saved selection…</option>
        ${presetList.map(p => `<option value="${esc(p.name)}">${esc(p.name)}</option>`).join('')}
      </select>
    </div>
    <input class="spp-filter" type="text" placeholder="Filter packs..." autocomplete="off">
    <button class="spp-deselect-all">Deselect All</button>
    <div class="spp-list">
      ${sorted.map(p => `
        <label class="spp-pack" data-creator="${esc(p.creator || '')}" ${p.creator ? `title="Created by ${esc(p.creator)}"` : ''}>
          <input type="checkbox" value="${p.id}" ${currentSet.has(p.id) ? 'checked' : ''}>
          ${esc(p.name)}
        </label>
      `).join('')}
    </div>
  `;

  div.querySelector('.spp-close').addEventListener('click', closeSlotPackPicker);

  const filterInput = div.querySelector('.spp-filter');
  filterInput.addEventListener('input', () => {
    const lower = filterInput.value.toLowerCase();
    div.querySelectorAll('.spp-pack').forEach(pack => {
      const name = (pack.textContent || '').toLowerCase();
      const creator = (pack.dataset.creator || '').toLowerCase();
      const match = lower ? (name.includes(lower) || creator.includes(lower)) : true;
      pack.style.display = match ? '' : 'none';
    });
  });

  div.querySelector('.spp-deselect-all').addEventListener('click', () => {
    div.querySelectorAll('.spp-pack input').forEach(cb => cb.checked = false);
    updateAssignments();
  });

  const updateAssignments = () => {
    const checked = [];
    div.querySelectorAll('.spp-pack input:checked').forEach(c => checked.push(c.value));
    if (checked.length > 0) {
      playerPackAssignments[playerId] = checked;
    } else {
      delete playerPackAssignments[playerId];
    }
    refreshSlotPackBadges();
    updatePackCount(); // per-player packs feed getAllNeededPacks()
  };

  div.querySelectorAll('.spp-pack input').forEach(cb => {
    cb.addEventListener('change', updateAssignments);
  });

  const presetSelect = div.querySelector('.spp-preset');
  presetSelect.addEventListener('change', () => {
    const name = presetSelect.value;
    if (!name) return;
    presetSelect.value = '';
    const preset = presetList.find(p => p.name === name);
    if (!preset) return;
    const installedIds = new Set(allPacks.filter(p => p.installed).map(p => p.id));
    const packs = [...new Set((preset.packs || []).filter(id => installedIds.has(id)))];
    div.querySelectorAll('.spp-pack input').forEach(cb => { cb.checked = packs.includes(cb.value); });
    updateAssignments();
  });

  document.body.appendChild(backdrop);
  document.body.appendChild(div);
  filterInput.focus();
}

function getAllNeededPacks() {
  // Same Video Mode assigns one clip per round from the shared selection, so
  // paused per-player assignments must not widen the pool (or inflate the
  // clip budget) — they only come back once the mode is switched off.
  if (isSameVideoModeOn()) return Array.from(selectedPacks);
  const needed = new Set(selectedPacks);
  for (const pid of Object.keys(playerPackAssignments)) {
    for (const packId of playerPackAssignments[pid]) {
      needed.add(packId);
    }
  }
  return Array.from(needed);
}

// Clip IDs that assignments must avoid: the session's in-game used set plus the
// persistent history. Returns an empty set (and thus disables avoidance) when
// the "avoid clip repetition" toggle is off — tracking itself is unaffected.
function getAvoidUsedIds() {
  const settings = getDefaultSettings();
  if (settings.avoidClipRepetition === false) return new Set();
  const used = new Set(gameStateCache?.usedClipIds || []);
  for (const id of clipHistory) used.add(id);
  return used;
}

// Narrows a candidate pool toward the preferred clip length: sort by distance
// from the target, then keep only clips inside a cushion window (widening the
// cushion until something matches). Falls back to the full sorted pool when no
// clip lands inside the widest cushion, so this only ever narrows.
function applyLengthPreference(pool, preferredLen) {
  if (preferredLen <= 0 || pool.length === 0) return pool;
  const sorted = [...pool].sort((a, b) => {
    const aDiff = Math.abs((a.durationMs || 0) - preferredLen);
    const bDiff = Math.abs((b.durationMs || 0) - preferredLen);
    return aDiff - bDiff;
  });
  const initialCushion = Math.max(2, Math.min(5, preferredLen / 1000 * 0.5));
  const maxCushion = Math.max(30, preferredLen / 1000);
  let cushion = initialCushion;
  let within;
  while (cushion <= maxCushion) {
    within = sorted.filter(c => Math.abs((c.durationMs || 0) - preferredLen) <= cushion * 1000);
    if (within.length > 0) break;
    cushion *= 2;
  }
  return within && within.length > 0 ? within : sorted;
}

// Picks one clip at random from the first non-empty candidate pool. `pools` is
// an ordered array of { build, replay }; each `build` is a thunk so a later tier
// is never materialised once an earlier one wins. The first non-empty tier wins,
// and its `replay` flag rides along on the result so the server knows to skip the
// persistent-history check for that assignment (see start-game in server.js).
//
// Three tiers, in priority order, for a player with a pack assignment:
//   1. their packs, never played        — the normal case
//   2. their packs, already played      — recycled, assignment still honoured
//   3. any selected pack, not yet used  — last resort (packs contributed nothing)
// Tier 2 only becomes reachable once *every* clip in the player's packs is
// already played, so it can never consume an unplayed clip that another player
// (global or otherwise) could otherwise have drawn. That keeps a pack-restricted
// player recycling within their own packs while unassigned players keep
// preferring unplayed clips.
//
// `blocked` (clips already picked earlier in THIS game) is never relaxed, so a
// clip can not repeat inside one game. `avoidSet` (session + persistent history)
// is the soft preference that tiers 2 and 3 bypass.
function pickClip(pools, preferredLen) {
  for (const tier of pools) {
    const available = applyLengthPreference(tier.build(), preferredLen);
    if (available.length === 0) continue;
    return {
      clip: available[Math.floor(Math.random() * available.length)],
      replay: !!tier.replay,
    };
  }
  return null;
}

// Same-video mode: one clip per round shared by every player, so there are no
// per-player packs to honour — just unplayed-first, then recycled.
function pickSameVideoClip(clips, avoidSet, blockedSet, preferredLen) {
  return pickClip([
    { build: () => clips.filter(c => !blockedSet.has(c.id) && !avoidSet.has(c.id)), replay: false },
    { build: () => clips.filter(c => !blockedSet.has(c.id)), replay: true },
  ], preferredLen);
}

function assignClipsPerPlayer(clips, connectedPlayers, preferredLen, avoidSet, blockedSet) {
  const blocked = new Set(blockedSet);
  const assignments = [];

  for (const p of connectedPlayers) {
    const playerPacks = getPlayerPacks(p.id);
    const freeInPacks = c => playerPacks.includes(c.packId) && !blocked.has(c.id);
    const chosen = pickClip([
      { build: () => clips.filter(c => freeInPacks(c) && !avoidSet.has(c.id)), replay: false },
      { build: () => clips.filter(c => freeInPacks(c)), replay: true },
      { build: () => clips.filter(c => !blocked.has(c.id)), replay: true },
    ], preferredLen);
    if (!chosen) return null;

    const assignment = { playerId: p.id, clipId: chosen.clip.id };
    if (chosen.replay) assignment.replay = true;
    assignments.push(assignment);
    blocked.add(chosen.clip.id);
  }

  return assignments;
}

function saveSelectedPacks() {
  localStorage.setItem('wd-selected-packs', JSON.stringify(Array.from(selectedPacks)));
}

/* ── Saved Selections (pack presets) ─────────────── */

const PACK_PRESETS_KEY = 'wd-pack-presets';

function loadPackPresets() {
  try {
    const raw = JSON.parse(localStorage.getItem(PACK_PRESETS_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter(p => p && typeof p.name === 'string' && Array.isArray(p.packs));
  } catch { return []; }
}

function persistPackPresets(presets) {
  localStorage.setItem(PACK_PRESETS_KEY, JSON.stringify(presets));
}

function saveCurrentSelection(name) {
  const presets = loadPackPresets();
  const existing = presets.findIndex(p => p.name === name);
  const preset = { name, packs: Array.from(selectedPacks), updated: new Date().toISOString() };
  if (existing >= 0) {
    presets[existing] = preset;
  } else {
    presets.push(preset);
  }
  persistPackPresets(presets);
  renderPackPresetMenu();
}

function deletePackPreset(name) {
  persistPackPresets(loadPackPresets().filter(p => p.name !== name));
  renderPackPresetMenu();
}

function applyPackPreset(name) {
  const preset = loadPackPresets().find(p => p.name === name);
  if (!preset) return;
  const installedIds = new Set(allPacks.filter(p => p.installed).map(p => p.id));
  selectedPacks = new Set([...new Set((preset.packs || []).filter(id => installedIds.has(id)))]);
  saveSelectedPacks();
  renderPackList(document.getElementById('pack-filter').value);
  updatePackCount();
  refreshSlotPackBadges();
}

function renderPackPresetMenu() {
  const list = document.getElementById('pack-preset-list');
  if (!list) return;
  const presets = loadPackPresets();
  list.innerHTML = '';

  if (presets.length === 0) {
    list.innerHTML = '<div class="pack-preset-item empty">No saved selections</div>';
    return;
  }

  for (const preset of presets) {
    const item = document.createElement('div');
    item.className = 'pack-preset-item';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'pack-preset-item-name';
    nameSpan.textContent = preset.name;
    nameSpan.title = `${preset.packs.length} packs`;
    nameSpan.addEventListener('click', () => {
      applyPackPreset(preset.name);
      closePackPresetMenu();
    });

    const deleteSpan = document.createElement('span');
    deleteSpan.className = 'pack-preset-item-delete';
    deleteSpan.textContent = '\u2715';
    deleteSpan.title = 'Delete selection';
    deleteSpan.addEventListener('click', (e) => {
      e.stopPropagation();
      deletePackPreset(preset.name);
    });

    item.appendChild(nameSpan);
    item.appendChild(deleteSpan);
    list.appendChild(item);
  }
}

function closePackPresetMenu() {
  const menu = document.getElementById('pack-preset-menu');
  if (menu) menu.classList.add('hidden');
}

function togglePackPresetMenu() {
  const menu = document.getElementById('pack-preset-menu');
  if (!menu) return;
  menu.classList.toggle('hidden');
  if (!menu.classList.contains('hidden')) {
    renderPackPresetMenu();
    document.getElementById('pack-preset-name')?.focus();
  }
}

function initPackPresets() {
  const btn = document.getElementById('packs-presets-btn');
  if (!btn || btn.dataset.bound) return;
  btn.dataset.bound = '1';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePackPresetMenu();
  });

  document.addEventListener('click', (e) => {
    const menu = document.getElementById('pack-preset-menu');
    if (!menu || menu.classList.contains('hidden')) return;
    const wrap = menu.closest('.pack-preset-wrap');
    if (wrap && wrap.contains(e.target)) return;
    closePackPresetMenu();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePackPresetMenu();
  });

  document.getElementById('pack-preset-save').addEventListener('click', () => {
    const input = document.getElementById('pack-preset-name');
    const name = input.value.trim();
    if (!name) return;
    saveCurrentSelection(name);
    input.value = '';
  });

  document.getElementById('pack-preset-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('pack-preset-save').click();
    }
  });
}

function removeInstalledPack(pid) {
  _actionPackId = null;
  selectedPacks.delete(pid);
  saveSelectedPacks();
  const a = document.createElement('a');
  a.href = 'steam://url/CommunityFilePage/' + (pid.startsWith('ws:') ? pid.slice(3) : pid);
  a.click();
  watchingForRemoval.add(pid);
  _removalStartedAt.set(pid, Date.now());
  renderPackList(document.getElementById('pack-filter').value);
  updatePackCount();
}

// Right-click → "Unlock Repetition". Exactly one prompt: the in-page confirm
// below. Once answered (either way) nothing else is asked — the pack's
// repetition lock is cleared without a success dialog and the lobby drops back
// to its normal pack list. Only genuine failures surface a second dialog; a
// silent no-op is what made this action look dead when it used a native
// `window.prompt` for the host secret that Electron cannot display.
async function clearPackHistory(pid) {
  const pack = allPacks.find(p => p.id === pid);
  const name = pack ? pack.name : pid;

  // Leave action-mode immediately so the lobby is back to its normal list
  // behind the confirm dialog (and stays there if the host cancels).
  _actionPackId = null;
  renderPackList(document.getElementById('pack-filter').value);

  const ok = await wdConfirm(
    `Clear every played clip from "${name}"? Those clips can be picked again in future games.`,
    'Unlock Repetition'
  );
  if (!ok) return;

  if (!socket || !socket.connected) {
    await wdAlert('Not connected to the host server.', 'Unlock Repetition');
    return;
  }
  const secret = await ensureHostSecret();
  if (!secret) {
    await wdAlert('Could not authenticate with the host server.', 'Unlock Repetition');
    return;
  }
  socket.emit('clear-pack-history', { packId: pid, secret }, async (res) => {
    if (!res || res.error) {
      await wdAlert(res?.error || 'Could not clear the repetition lock.', 'Unlock Repetition');
      return;
    }
    if (Array.isArray(res.clipPlayHistory)) clipHistory = res.clipPlayHistory;
    if (gameStateCache && Array.isArray(gameStateCache.usedClipIds)) {
      const prefix = pid.endsWith('/') ? pid : `${pid}/`;
      gameStateCache.usedClipIds = gameStateCache.usedClipIds.filter(id => !String(id).startsWith(prefix));
    }
    // Refreshes the clip budget with the newly unplayed clips.
    updatePackCount();
  });
}

function renderPackList(filterText) {
  const list = document.getElementById('pack-list');
  const lower = (filterText || '').toLowerCase();
  let filtered = lower ? allPacks.filter(p => p.name.toLowerCase().includes(lower) || (p.creator || '').toLowerCase().includes(lower)) : [...allPacks];

  const installed = filtered.filter(p => p.installed);
  const uninstalled = filtered.filter(p => !p.installed);

  let html = '';

  for (const p of installed) {
    const removing = watchingForRemoval.has(p.id);
    if (_actionPackId === p.id) {
      const creatorTitle = p.creator ? ` title="Created by ${esc(p.creator)}"` : '';
      html += `<div class="pack-card installed action-mode" data-pid="${p.id}"${creatorTitle}><div class="pack-action-label">Unlock Repetition</div><div class="pack-action-label">Remove Pack</div><div class="pack-info"><div class="pack-name">${esc(p.name)}</div><div class="pack-count">${p.clipCount} clips</div></div></div>`;
    } else if (removing) {
      html += `<div class="pack-card installed removing" data-pid="${p.id}"><div class="pack-thumb">🎬</div><div class="pack-info"><div class="pack-name">Removing...</div><div class="pack-count">${p.clipCount} clips</div></div></div>`;
    } else {
      const sel = selectedPacks.has(p.id) ? ' selected' : '';
      // Never paint the "waiting on Steam" hourglass on a card the catalog
      // already reports as installed. `waitingOnSteam` can be stale (the poll is
      // paused outside the lobby), and an installed pack is by definition done.
      const thumb = p.previewUrl
        ? `<img class="pack-thumb" src="${p.previewUrl}" alt="" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'"><div class="pack-thumb" style="display:none">🎬</div>`
        : `<div class="pack-thumb">🎬</div>`;
      const creatorTitle = p.creator ? ` title="Created by ${esc(p.creator)}"` : '';
      html += `<div class="pack-card installed${sel}" data-pid="${p.id}"${creatorTitle}>${thumb}<div class="pack-info"><div class="pack-name">${esc(p.name)}</div><div class="pack-count">${p.clipCount} clips</div></div></div>`;
    }
  }

  if (uninstalled.length > 0) {
    html += `<div class="pack-section-separator"><span>Available on Workshop (${uninstalled.length})</span></div>`;
    for (const p of uninstalled) {
      if (_actionPackId === p.id) {
        const creatorTitle = p.creator ? ` title="Created by ${esc(p.creator)}"` : '';
        html += `<div class="pack-card action-mode" data-pid="${p.id}"${creatorTitle}><div class="pack-action-label">Add Pack</div><div class="pack-info"><div class="pack-name">${esc(p.name)}</div><div class="pack-count">Not installed</div></div></div>`;
      } else {
        const waiting = waitingOnSteam.has(p.id) ? ' waiting' : '';
        const creatorTitle = p.creator ? ` title="Created by ${esc(p.creator)}"` : '';
        html += `<div class="pack-card${waiting}" data-pid="${p.id}"${creatorTitle}><div class="pack-thumb">🎬</div><div class="pack-info"><div class="pack-name">${esc(p.name)}</div><div class="pack-count">Not installed</div></div></div>`;
      }
    }
  }

  list.innerHTML = html;

  list.querySelectorAll('.pack-card').forEach(el => {
    const pid = el.dataset.pid;
    const pack = allPacks.find(p => p.id === pid);
    if (!pack) return;

    if (el.classList.contains('action-mode')) {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const label = e.target.closest('.pack-action-label');
        if (!label) return;
        if (pack.installed) {
          if (label.textContent.trim() === 'Unlock Repetition') {
            clearPackHistory(pid);
          } else {
            removeInstalledPack(pid);
          }
        } else {
          _actionPackId = null;
          openSteamWorkshop(pid);
        }
      });
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        setTimeout(() => {
          _actionPackId = null;
          renderPackList(document.getElementById('pack-filter').value);
        }, 0);
      });
      return;
    }

    if (el.classList.contains('removing')) return;

    if (pack.installed) {
      el.addEventListener('click', () => {
        if (selectedPacks.has(pid)) {
          selectedPacks.delete(pid);
          el.classList.remove('selected');
        } else {
          selectedPacks.add(pid);
          el.classList.add('selected');
        }
        saveSelectedPacks();
        updatePackCount();
      });
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (_actionPackId === pid) { _actionPackId = null; } else { _actionPackId = pid; }
        renderPackList(document.getElementById('pack-filter').value);
      });
    } else {
      el.addEventListener('click', () => openSteamWorkshop(pid));
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        if (_actionPackId === pid) { _actionPackId = null; } else { _actionPackId = pid; }
        renderPackList(document.getElementById('pack-filter').value);
      });
    }
  });

  if (_actionPackId) {
    setTimeout(() => {
      if (!_actionPackId) return;
      const dismiss = () => {
        _actionPackId = null;
        renderPackList(document.getElementById('pack-filter').value);
        document.removeEventListener('click', dismiss);
        document.removeEventListener('keydown', esc);
      };
      const esc = (e) => { if (e.key === 'Escape') dismiss(); };
      document.addEventListener('click', dismiss);
      document.addEventListener('keydown', esc);
    }, 100);
  }

  requestAnimationFrame(() => {
    const h = list.scrollHeight;
    const locked = +list.dataset.lockedHeight || 0;
    if (h > locked) {
      list.style.minHeight = h + 'px';
      list.dataset.lockedHeight = h;
    }
  });
}

function loadPacks() {
  initPackPresets();
  bindPackUiOnce();
  fetch('/api/clips/catalog')
    .then(r => r.json())
    .then(packs => {
      allPacks = packs;
      // Only auto-select installed packs if no saved selection
      if (selectedPacks.size === 0) {
        packs.filter(p => p.installed).forEach(p => selectedPacks.add(p.id));
        saveSelectedPacks();
      }
      // Prune selected packs that are no longer installed
      const installedIds = new Set(packs.filter(p => p.installed).map(p => p.id));
      for (const id of selectedPacks) {
        if (!installedIds.has(id)) selectedPacks.delete(id);
      }
      saveSelectedPacks();
      renderPackList(document.getElementById('pack-filter').value);
      updatePackCount();
      startSteamPoll();
    });
}

// Static pack-panel listeners are bound exactly once. loadPacks() runs again for
// every game (game-created and when the lobby is shown after a game), and
// re-adding these used to stack duplicate handlers on every game.
function bindPackUiOnce() {
  if (_packUiBound) return;
  _packUiBound = true;

  document.getElementById('pack-filter').addEventListener('input', (e) => {
    renderPackList(e.target.value);
  });

  document.getElementById('packs-select-all').addEventListener('click', () => {
    document.querySelectorAll('.pack-card.installed:not(.action-mode):not(.removing)').forEach(el => {
      selectedPacks.add(el.dataset.pid);
      el.classList.add('selected');
    });
    saveSelectedPacks();
    updatePackCount();
  });

  document.getElementById('packs-deselect-all').addEventListener('click', () => {
    document.querySelectorAll('.pack-card').forEach(el => {
      selectedPacks.delete(el.dataset.pid);
      el.classList.remove('selected');
    });
    saveSelectedPacks();
    updatePackCount();
  });

  document.getElementById('packs-refresh')?.addEventListener('click', async () => {
    const btn = document.getElementById('packs-refresh');
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    btn.textContent = 'Refreshing...';
    try {
      await refreshPacks();
    } catch {
      // keep the current list on failure
    } finally {
      btn.disabled = false;
      btn.textContent = 'Refresh';
    }
  });
}

function openSteamWorkshop(workshopId) {
  const numericId = workshopId.startsWith('ws:') ? workshopId.slice(3) : workshopId;
  const a = document.createElement('a');
  a.href = 'steam://url/CommunityFilePage/' + numericId;
  a.click();
  waitingOnSteam.add(workshopId);
  _installStartedAt.set(workshopId, Date.now());
  renderPackList(document.getElementById('pack-filter').value);
}

function clearSteamWait(id, { select = false } = {}) {
  waitingOnSteam.delete(id);
  _installStartedAt.delete(id);
  if (select) selectedPacks.add(id);
}

function clearRemovalWatch(id) {
  watchingForRemoval.delete(id);
  _removalStartedAt.delete(id);
}

function steamWaitExpired(startedAt) {
  return !!startedAt && (Date.now() - startedAt) > STEAM_WAIT_TIMEOUT_MS;
}

function startSteamPoll() {
  if (_steamPollTimer) return;
  _steamPollTimer = setInterval(async () => {
    if (waitingOnSteam.size === 0 && watchingForRemoval.size === 0) return;
    let changed = false;

    // Iterate a copy: the set is mutated while awaiting the fetch below.
    for (const id of [...waitingOnSteam]) {
      if (steamWaitExpired(_installStartedAt.get(id))) {
        clearSteamWait(id);
        changed = true;
        continue;
      }
      try {
        const res = await fetch('/api/pack-installed/' + id).then(r => r.json());
        if (res.installed && res.ready) {
          clearSteamWait(id, { select: true });
          saveSelectedPacks();
          changed = true;
        }
      } catch {}
    }

    for (const id of [...watchingForRemoval]) {
      if (steamWaitExpired(_removalStartedAt.get(id))) {
        clearRemovalWatch(id);
        changed = true;
        continue;
      }
      try {
        const res = await fetch('/api/pack-installed/' + id).then(r => r.json());
        if (!res.installed) {
          clearRemovalWatch(id);
          changed = true;
        }
      } catch {}
    }

    if (changed) {
      // Re-render from the state change first (drops the hourglass / "Removing"
      // shroud immediately), then refresh the catalog + clip library. The rescan
      // can take a while on a big library and must not gate the icon.
      renderPackList(document.getElementById('pack-filter')?.value || '');
      updatePackCount();
      refreshPacks().catch(() => {});
    }
  }, 5000);
}

function stopSteamPoll() {
  if (_steamPollTimer) {
    clearInterval(_steamPollTimer);
    _steamPollTimer = null;
  }
}

async function refreshPacks() {
  // The Steam poll, the Refresh button, and a post-install detection can all
  // ask for a rescan at the same time; one catalog refresh at a time is enough
  // (and avoids two concurrent /api/clips/rescan runs racing on the pack index).
  if (_refreshPacksPromise) return _refreshPacksPromise;
  _refreshPacksPromise = doRefreshPacks().finally(() => { _refreshPacksPromise = null; });
  return _refreshPacksPromise;
}

async function doRefreshPacks() {
  const filterVal = document.getElementById('pack-filter')?.value || '';
  await fetch('/api/clips/rescan', { method: 'POST' });
  const packs = await fetch('/api/clips/catalog').then(r => r.json());
  allPacks = packs;
  const freshInstalled = new Set(packs.filter(p => p.installed).map(p => p.id));
  // Self-heal stale Steam waiters from the catalog. This is what makes the
  // Refresh button (and the poll's post-install refresh) clear a stuck card
  // even if the watcher timer was dead while the pack finished installing.
  for (const id of [...waitingOnSteam]) {
    const pack = packs.find(p => p.id === id);
    if (pack && pack.installed && pack.clipCount > 0) {
      clearSteamWait(id, { select: true });
    }
  }
  for (const id of [...watchingForRemoval]) {
    if (!freshInstalled.has(id)) clearRemovalWatch(id);
  }
  for (const pid of Object.keys(playerPackAssignments)) {
    playerPackAssignments[pid] = playerPackAssignments[pid].filter(id => freshInstalled.has(id));
    if (playerPackAssignments[pid].length === 0) delete playerPackAssignments[pid];
  }
  for (const id of [...selectedPacks]) {
    if (!freshInstalled.has(id)) selectedPacks.delete(id);
  }
  saveSelectedPacks();
  renderPackList(filterVal);
  updatePackCount();
}

// Clip budget for the currently selected packs: how many eligible clips exist,
// how many of those are still unplayed, and how many the game needs. Fetched
// from the same pool autoAssignAndStart draws from (getAllNeededPacks, which
// includes per-player pack assignments only while Same Video Mode is off), and
// debounced + sequence-guarded so a slow earlier response can not overwrite a
// newer one.
let packCountToken = 0;
let packCountTimer = null;
function updatePackCount() {
  const packs = getAllNeededPacks();
  const countEl = document.getElementById('pack-count');
  const budgetEl = document.getElementById('clip-budget');
  if (packs.length === 0) {
    clearTimeout(packCountTimer);
    countEl.textContent = 'No packs selected';
    if (budgetEl) budgetEl.textContent = '';
    return;
  }
  clearTimeout(packCountTimer);
  packCountTimer = setTimeout(() => {
    const token = ++packCountToken;
    const minDub = document.getElementById('set-dub-min').value || 1000;
    fetch(`/api/clips?packs=${packs.join(',')}&minDub=${minDub}`)
      .then(r => r.json())
      .then(clips => {
        if (token !== packCountToken) return;
        countEl.textContent = `${clips.length} available clips (${packs.length} packs)`;
        availableClips = clips;
        if (budgetEl) renderClipBudget(clips, budgetEl);
      })
      .catch(() => {});
  }, 150);
}

// Warns before the host clicks Start rather than failing at assignment time.
// The unplayed count is a preference, so a shortfall is amber (repeats get used
// to fill the gap); only running out of eligible clips entirely is fatal.
function renderClipBudget(clips, el) {
  const rounds = parseInt(document.getElementById('set-rounds').value) || 3;
  const playersConnected = players.filter(p => p.connected).length;
  const sameVideoMode = document.getElementById('set-same-video-mode')?.checked;
  const needed = sameVideoMode ? rounds : rounds * playersConnected;

  el.className = 'hint';
  if (needed <= 0 || clips.length === 0) {
    el.textContent = clips.length === 0 ? 'No eligible clips in the selected packs' : '';
    return;
  }

  const tracking = document.getElementById('set-avoid-clip-repetition')?.checked !== false;
  const avoidSet = getAvoidUsedIds();
  const unplayed = tracking ? clips.filter(c => !avoidSet.has(c.id)).length : clips.length;

  if (clips.length < needed) {
    el.className = 'hint hint-error';
    el.textContent = `Not enough clips even with repeats — ${clips.length} eligible, need ${needed}. Add packs or lower the minimum dub length.`;
    return;
  }
  if (!tracking) {
    el.textContent = `${clips.length} eligible for ${needed} — repeats not being avoided`;
    return;
  }
  if (unplayed < needed) {
    el.className = 'hint hint-warn';
    el.textContent = `${unplayed} unplayed of ${clips.length} — need ${needed}, so ${needed - unplayed} will be repeats`;
    return;
  }
  el.textContent = `${unplayed} unplayed clips available (need ${needed})`;
}

// Settings change listeners
document.getElementById('set-rounds')?.addEventListener('change', () => { updatePackCount(); emitSettings(); });
document.getElementById('set-record-timer')?.addEventListener('change', emitSettings);
document.getElementById('set-vote-timer')?.addEventListener('change', emitSettings);
document.getElementById('set-dub-min')?.addEventListener('change', () => { updatePackCount(); emitSettings(); });
document.getElementById('set-same-video-mode')?.addEventListener('change', () => { updatePackCount(); updatePackAssignmentUI(); emitSettings(); });
document.getElementById('set-avoid-clip-repetition')?.addEventListener('change', () => { updatePackCount(); emitSettings(); });
document.getElementById('set-live')?.addEventListener('change', emitSettings);
document.getElementById('set-pref-length')?.addEventListener('change', emitSettings);
document.getElementById('set-transcribe')?.addEventListener('change', emitSettings);
document.getElementById('set-transcribe-model')?.addEventListener('change', emitSettings);
document.getElementById('set-transcribe-cuda')?.addEventListener('change', () => {
  emitSettings();
  syncTranscribeCapability();
});
document.getElementById('set-transcribe')?.addEventListener('change', () => {
  syncTranscribeCapability();
});
document.getElementById('set-compress-enabled')?.addEventListener('change', emitSettings);
document.getElementById('set-compress-preset')?.addEventListener('change', emitSettings);
document.getElementById('set-compress-retry-preset')?.addEventListener('change', emitSettings);
document.getElementById('set-compress-concurrent')?.addEventListener('change', emitSettings);

    document.getElementById('set-play-music')?.addEventListener('change', (e) => {
      playMusicEnabled = e.target.checked;
      if (!playMusicEnabled) {
        stopCurrentMusic();
        clearEndMusicTimer();
        lastDubMusicSetting = dubMusicEnabled;
        dubMusicEnabled = false;
        const dubToggle = document.getElementById('set-dub-music');
        if (dubToggle) dubToggle.checked = false;
      } else {
        dubMusicEnabled = lastDubMusicSetting;
        const dubToggle = document.getElementById('set-dub-music');
        if (dubToggle) dubToggle.checked = dubMusicEnabled;
        if (musicKind) {
          if (musicKind === 'dub') {
            if (dubMusicEnabled) playHostMusic('dub');
          } else {
            playHostMusic(musicKind);
          }
        }
      }
      saveSettings();
    });
    document.getElementById('set-dub-music')?.addEventListener('change', (e) => {
      dubMusicEnabled = e.target.checked;
      if (!dubMusicEnabled) {
        if (musicKind === 'dub') {
          stopCurrentMusic();
          clearEndMusicTimer();
        }
      } else if (musicKind === 'dub') {
        playHostMusic('dub');
      }
      saveSettings();
    });
    document.getElementById('set-audio-normalize')?.addEventListener('change', emitSettings);
    document.getElementById('set-audio-target-lufs')?.addEventListener('change', emitSettings);
    document.getElementById('set-music-volume')?.addEventListener('input', () => { applyMusicVolumes(); saveSettings(); });
    document.getElementById('set-dub-music-volume')?.addEventListener('input', () => { applyMusicVolumes(); saveSettings(); });

document.getElementById('set-wait-audience-votes')?.addEventListener('change', emitSettings);
document.getElementById('set-audience-sfx')?.addEventListener('change', emitSettings);

document.getElementById('more-settings-btn')?.addEventListener('click', () => {
  syncInGameMenu();
  loadAvailableModels();
  syncTranscribeCapability();
  document.getElementById('more-settings-overlay').style.display = 'flex';
});
document.getElementById('top-options-btn')?.addEventListener('click', () => {
  syncInGameMenu();
  loadAvailableModels();
  syncTranscribeCapability();
  document.getElementById('more-settings-overlay').style.display = 'flex';
});
document.getElementById('more-settings-close')?.addEventListener('click', () => {
  document.getElementById('more-settings-overlay').style.display = 'none';
});
document.getElementById('more-settings-overlay')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) {
    e.currentTarget.style.display = 'none';
  }
});

function syncInGameMenu() {
  const inGame = !!gameStateCache && gameStateCache.state !== 'lobby';
  document.getElementById('more-settings-overlay')?.classList.toggle('in-game', inGame);
}

document.getElementById('restore-defaults-btn')?.addEventListener('click', async () => {
  const inGame = document.getElementById('more-settings-overlay')?.classList.contains('in-game');
  const DEFAULTS = {
    'set-rounds': { value: 6 },
    'set-record-timer': { value: 80 },
    'set-vote-timer': { value: 30 },
    'set-dub-min': { value: 1000 },
    'set-pref-length': { value: 0 },
    'set-live': { checked: false },
    'set-same-video-mode': { checked: false },
    'set-video-replay-count': { value: 2 },
    'set-compress-enabled': { checked: true },
    'set-compress-preset': { value: 'slow' },
    'set-compress-retry-preset': { value: 'medium' },
    'set-compress-concurrent': { value: 2 },
    'set-delete-cache-on-shutdown': { checked: false },
    'set-audio-normalize': { checked: true },
    'set-audio-target-lufs': { value: -20 },
    'set-transcribe': { checked: true },
    'set-transcribe-model': { value: 'large' },
    'set-transcribe-cuda': { checked: false },

    'set-play-music': { checked: true },
    'set-dub-music': { checked: true },
    'set-music-volume': { value: 1 },
    'set-dub-music-volume': { value: 1 },
    'set-wait-audience-votes': { checked: false },
    'set-audience-sfx': { checked: true },
    'set-avoid-clip-repetition': { checked: true },
  };
  Object.entries(DEFAULTS).forEach(([id, def]) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (inGame && el.closest('.pre-game-only')) return;
    if ('value' in def) el.value = def.value;
    if ('checked' in def) el.checked = def.checked;
  });
  dubMusicEnabled = true;
  lastDubMusicSetting = true;
  applyMusicVolumes();
  // Restore Defaults picks `large`; if that model isn't installed, snap back to
  // one that is (and re-disable anything missing).
  if (availableModels) setAvailableModels(availableModels);
  saveSettings();
  emitSettings();
  // Re-apply installed-binary gating; on a CUDA-only install Restore Defaults
  // must not leave the CUDA toggle off and strand transcription on the CPU path.
  await syncTranscribeCapability();
});

// ── Installed Whisper capability ──────────────────────────────

// The main process validates the CPU/CUDA folders and models and derives the
// only usable transcription settings. This mirror applies them to the controls
// so the dashboard can never enable a missing backend or disable CUDA when
// there is no CPU fallback.
let transcribeCapability = null;
let syncTranscribePromise = null;

function syncTranscribeCapability() {
  if (!window.electronAPI?.getTranscribeCapability) return Promise.resolve(null);
  if (syncTranscribePromise) return syncTranscribePromise.then(() => syncTranscribeCapability());
  syncTranscribePromise = (async () => {
    try {
      const cap = await window.electronAPI.getTranscribeCapability();
      transcribeCapability = cap;
      setAvailableModels(cap.availableModels);

      const transcribeToggle = document.getElementById('set-transcribe');
      const cudaToggle = document.getElementById('set-transcribe-cuda');
      const hint = document.getElementById('model-missing-hint');
      const hintText = document.getElementById('model-missing-text');
      const cudaLockedHint = document.getElementById('cuda-locked-hint');

      if (transcribeToggle) {
        transcribeToggle.disabled = !cap.canTranscribe;
        transcribeToggle.checked = cap.enabled;
      }
      if (cudaToggle) {
        // CUDA can only be switched off when a CPU fallback is installed, and
        // can never be switched on when no CUDA folder is installed.
        cudaToggle.disabled = !cap.cudaInstalled || !cap.cpuInstalled;
        cudaToggle.checked = cap.useCuda;
      }
      if (hint && hintText) {
        if (!cap.hasBinary) hintText.textContent = 'No Whisper CPU or CUDA installed. ';
        else if (!cap.modelsInstalled) hintText.textContent = 'No whisper models installed. ';
        hint.style.display = cap.canTranscribe ? 'none' : 'block';
      }
      if (cudaLockedHint) {
        cudaLockedHint.style.display = (cap.cudaInstalled && !cap.cpuInstalled) ? 'block' : 'none';
      }

      emitSettings();
      return cap;
    } catch (err) {
      console.warn('[settings] Could not check Whisper capability:', err);
      return null;
    } finally {
      syncTranscribePromise = null;
    }
  })();
  return syncTranscribePromise;
}

let emitSettingsTimer;
function emitSettings() {
  saveSettings();
  if (emitSettingsTimer) clearTimeout(emitSettingsTimer);
  emitSettingsTimer = setTimeout(() => {
    if (roomCode) {
      socket.emit('update-settings', { roomCode, settings: getDefaultSettings() });
    }
  }, 300);
}

/* ── Whisper model availability ───────────────────── */

// Only models whose .bin is actually present are selectable, so a saved setting
// can never point at a file that isn't there. `available` arrives best-first.
let availableModels = null;

function setAvailableModels(models) {
  // Non-array means the server couldn't inspect a models dir at all (plain node
  // dev mode). Leave the static list untouched rather than disabling the feature.
  if (!Array.isArray(models)) return;
  availableModels = models;
  const sel = document.getElementById('set-transcribe-model');
  if (!sel) return;
  const toggle = document.getElementById('set-transcribe');
  const hint = document.getElementById('model-missing-hint');
  const hintText = document.getElementById('model-missing-text');

  for (const opt of sel.options) {
    const base = opt.dataset.baseLabel ?? opt.textContent;
    opt.dataset.baseLabel = base;
    const ok = availableModels.includes(opt.value);
    opt.disabled = !ok;
    opt.textContent = ok ? base : `${base} — not installed`;
  }

  if (availableModels.length === 0) {
    // Nothing to transcribe with: say so instead of letting every dub fail silently.
    sel.disabled = true;
    if (toggle) { toggle.checked = false; toggle.disabled = true; }
    if (hint) {
      if (hintText) hintText.textContent = 'No whisper models installed. ';
      hint.style.display = 'block';
    }
    emitSettings();
    return;
  }

  sel.disabled = false;
  // When the main process reports installed binaries, syncTranscribeCapability
  // owns the transcription toggles and hint (a model alone is not enough).
  if (!transcribeCapability) {
    if (toggle) toggle.disabled = false;
    if (hint) hint.style.display = 'none';
  }

  if (!availableModels.includes(sel.value)) {
    const was = sel.value;
    sel.value = availableModels[0];
    console.warn(`[settings] Whisper model "${was}" is not installed — switched to "${sel.value}"`);
    emitSettings();
  }
}

async function loadAvailableModels() {
  try {
    const res = await fetch('/api/transcribe-models', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    setAvailableModels(data.available);
  } catch {
    // Keep the static option list (no server = nothing to transcribe with anyway).
  }
  await syncTranscribeCapability();
}

document.getElementById('model-setup-link')?.addEventListener('click', async (e) => {
  e.preventDefault();
  if (typeof window.electronAPI !== 'undefined') {
    await window.electronAPI.rerunSetupWizard();
  }
});

/* ── Clip Picker ──────────────────────────────────── */

document.getElementById('start-game-btn').addEventListener('click', () => {
  if (!roomCode || players.filter(p => p.connected).length < 1) return;
  if (selectedPacks.size === 0) {
    document.getElementById('start-error').textContent = 'Please select at least one clip pack';
    return;
  }
  autoAssignAndStart(getDefaultSettings());
});

function autoAssignAndStart(settings) {
  const isSameVideoMode = settings.sameVideoMode;
  const packs = getAllNeededPacks();
  const minDub = parseInt(document.getElementById('set-dub-min').value) || 1000;
  const url = packs.length > 0 ? `/api/clips?packs=${packs.join(',')}&minDub=${minDub}` : `/api/clips?minDub=${minDub}`;
  const avoidSet = getAvoidUsedIds();
  const preferredLen = settings.preferredLengthMs || 0;
  const connectedPlayers = players.filter(p => p.connected);
  const totalRounds = parseInt(document.getElementById('set-rounds').value) || 3;

  fetch(url)
    .then(r => r.json())
    .then(async clips => {
      const allAssignments = [];
      const blockedIds = new Set();

      if (isSameVideoMode) {
        // Same-video mode: pick 1 clip per round, assign to all players
        for (let r = 0; r < totalRounds; r++) {
          const chosen = pickSameVideoClip(clips, avoidSet, blockedIds, preferredLen);
          if (!chosen) {
            await wdAlert(`Not enough available clips for round ${r + 1}`, 'Cannot start game');
            playHostMusic('lobby');
            return;
          }
          blockedIds.add(chosen.clip.id);
          const round = [{ clipId: chosen.clip.id }];
          if (chosen.replay) round[0].replay = true;
          allAssignments.push(round);
        }
      } else {
        // Normal mode: assign clips per player
        for (let r = 0; r < totalRounds; r++) {
          const roundAssignments = assignClipsPerPlayer(clips, connectedPlayers, preferredLen, avoidSet, blockedIds);
          if (!roundAssignments || roundAssignments.length < connectedPlayers.length) {
            await wdAlert(`Not enough available clips for round ${r + 1}`, 'Cannot start game');
            playHostMusic('lobby');
            return;
          }
          for (const a of roundAssignments) {
            blockedIds.add(a.clipId);
          }
          allAssignments.push(roundAssignments);
        }
      }

      // Build per-round playback queues
      playbackQueues = {};
      for (let r = 0; r < allAssignments.length; r++) {
        if (isSameVideoMode) {
          // Same-video mode: single clip per round
          const clipId = allAssignments[r][0].clipId;
          const clip = clips.find(c => c.id === clipId);
          if (clip) {
            const connectedPlayers = players.filter(p => p.connected);
            playbackQueues[r + 1] = connectedPlayers.map(p => ({
              playerId: p.id,
              playerName: p.name,
              clipId: clip.id,
              clipName: clip.name,
              videoUrl: normalizedClipVideoUrl(clip.id),
              metaUrl: `/api/clips/${encodeURIComponent(clip.id)}/meta`,
              recordingPath: null,
              transcriptSegments: null,
              dubTimings: clip.dubTimings || [],
            }));
          }
        } else {
          availableClips = clips;
          buildPlaybackQueue(allAssignments[r], r + 1);
        }
      }
      setRoundPlayback(1);

      socket.emit('update-settings', { roomCode, settings: getDefaultSettings() });
      socket.emit('start-game', { roomCode, allAssignments }, (res) => {
        if (res?.success) {
          reorderPlaybackQueues(res.playbackOrders);
          setRoundPlayback(1);
        } else if (res?.error === 'duplicate_clip') {
          if (gameStateCache && res.usedClipIds) gameStateCache.usedClipIds = res.usedClipIds;
          if (Array.isArray(res.clipPlayHistory)) clipHistory = res.clipPlayHistory;

          // Retry with clean used IDs (re-seed from the server's fresh sets)
          const fallbackAll = [];
          const fallbackAvoid = settings.avoidClipRepetition === false
            ? new Set()
            : new Set([...(res.usedClipIds || []), ...(res.clipPlayHistory || [])]);
          const fallbackBlocked = new Set();
          for (let r = 0; r < totalRounds; r++) {
            if (isSameVideoMode) {
              const chosen = pickSameVideoClip(clips, fallbackAvoid, fallbackBlocked, preferredLen);
              if (!chosen) {
                document.getElementById('start-error').textContent = 'Failed to find fallback clips';
                playHostMusic('lobby');
                return;
              }
              fallbackBlocked.add(chosen.clip.id);
              const round = [{ clipId: chosen.clip.id }];
              if (chosen.replay) round[0].replay = true;
              fallbackAll.push(round);
            } else {
              const roundAssignments = assignClipsPerPlayer(clips, connectedPlayers, preferredLen, fallbackAvoid, fallbackBlocked);
              if (!roundAssignments || roundAssignments.length < connectedPlayers.length) {
                document.getElementById('start-error').textContent = 'Failed to find fallback clips';
                playHostMusic('lobby');
                return;
              }
              for (const a of roundAssignments) fallbackBlocked.add(a.clipId);
              fallbackAll.push(roundAssignments);
            }
          }

          playbackQueues = {};
          for (let r = 0; r < fallbackAll.length; r++) {
            if (isSameVideoMode) {
              const clipId = fallbackAll[r][0].clipId;
              const clip = clips.find(c => c.id === clipId);
              if (clip) {
                const connectedPlayers = players.filter(p => p.connected);
                playbackQueues[r + 1] = connectedPlayers.map(p => ({
                  playerId: p.id,
                  playerName: p.name,
                  clipId: clip.id,
                  clipName: clip.name,
                  videoUrl: normalizedClipVideoUrl(clip.id),
                  metaUrl: `/api/clips/${encodeURIComponent(clip.id)}/meta`,
                  recordingPath: null,
                  transcriptSegments: null,
                  dubTimings: clip.dubTimings || [],
                }));
              }
            } else {
              buildPlaybackQueue(fallbackAll[r], r + 1);
            }
          }
          setRoundPlayback(1);

          socket.emit('update-settings', { roomCode, settings: getDefaultSettings() });
          socket.emit('start-game', { roomCode, allAssignments: fallbackAll }, (res2) => {
            if (res2?.success) {
              reorderPlaybackQueues(res2.playbackOrders);
              setRoundPlayback(1);
            } else if (res2?.error === 'cancelled') {
              // Superseded by a cancel/new flow; that flow owns the UI now.
            } else {
              document.getElementById('start-error').textContent = res2?.error || 'Failed to start';
              playHostMusic('lobby');
            }
          });
        } else if (res?.error === 'cancelled') {
          // Superseded by a cancel/new flow; that flow owns the UI now.
        } else {
          document.getElementById('start-error').textContent = res?.error || 'Failed to start';
          playHostMusic('lobby');
        }
      });
    });
}


function normalizedClipVideoUrl(clipId) {
  const base = `/api/clips/${encodeURIComponent(clipId)}/video`;
  const s = getDefaultSettings();
  return s.audioNormalizeEnabled ? `${base}?normalized=1&lufs=${s.audioTargetLufs ?? -20}` : base;
}

function buildPlaybackQueue(assignments, roundNum) {
  // Order matches the server's playbackOrder (shuffled server-side)
  const queue = assignments.map(a => {
    const clip = availableClips.find(c => c.id === a.clipId);
    const player = players.find(p => p.id === a.playerId);
    return {
      playerId: a.playerId,
      playerName: player?.name || 'Unknown',
      clipId: a.clipId,
      dubTimings: clip?.dubTimings || [],
      videoUrl: normalizedClipVideoUrl(a.clipId),
      metaUrl: clip?.metaUrl || '',
      recordingPath: null,
      name: clip?.name || '',
    };
  });
  if (roundNum) {
    playbackQueues[roundNum] = queue;
  }
  playbackQueue = queue;
  playbackIndex = -1;
}

function setRoundPlayback(roundNum) {
  playbackQueue = playbackQueues[roundNum] || [];
  playbackIndex = -1;
}

function reorderPlaybackQueues(playbackOrders) {
  if (!playbackOrders) return;
  for (let r = 0; r < playbackOrders.length; r++) {
    const order = playbackOrders[r];
    const queue = playbackQueues[r + 1];
    if (!order || !queue) continue;
    const orderMap = new Map(order.map((pid, i) => [pid, i]));
    queue.sort((a, b) => (orderMap.get(a.playerId) ?? 999) - (orderMap.get(b.playerId) ?? 999));
  }
}

/* ── Game Running ─────────────────────────────────── */

function renderGamePlayers(gameState) {
  const container = document.getElementById('game-players');
  const isDub = gameState.state === 'dub';
  const isVoting = gameState.state === 'voting';
  const isGameOver = gameState.state === 'gameOver' || gameState.state === 'results';
  const submissions = gameState.currentRoundSubmissions || {};
  const votedSet = new Set(gameState.voteSubmitted || []);

  container.innerHTML = gameState.players.map(p => {
    let statusClass = '';
    let statusText = '⏳ Waiting';
    let kickBtn = '';

    if (!p.connected) {
      statusClass = 'disconnected';
      statusText = '⚠ Disconnected';
      kickBtn = `<button class="gp-kick-btn" data-pid="${p.id}">Kick</button>`;
    } else if (isDub) {
      const sub = submissions[p.id];
      if (sub) {
        if (sub.skipped) {
          statusClass = 'skipped';
          statusText = '⏭ Skipped';
        } else if (sub.submitted) {
          statusClass = 'submitted';
          statusText = '✅ Submitted';
        }
      }
    } else if (isVoting && votedSet.has(p.id)) {
      statusClass = 'submitted';
      statusText = '✅ Voted';
    }

    const emojiHtml = p.emoji ? emojiToImgStr(p.emoji, 'gp-emoji', 16) : '';
    return `
      <div class="game-player-card ${statusClass}" data-pid="${p.id}">
        <div class="gp-name"><span class="gp-emoji">${emojiHtml}</span>${esc(p.name)}</div>
        <div class="gp-status ${statusClass}">${statusText}</div>
        ${kickBtn}
        ${isDub && p.connected
          ? `<button class="gp-skip-btn" data-pid="${p.id}">Skip</button>`
          : ''}
      </div>
    `;
  }).join('');

  container.querySelectorAll('.gp-skip-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      socket.emit('skip-player-recording', { roomCode, playerId: btn.dataset.pid });
    });
  });

  container.querySelectorAll('.gp-kick-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (await wdConfirm('Kick this disconnected player?', 'Kick player')) {
        socket.emit('kick-player', { roomCode, targetId: btn.dataset.pid });
      }
    });
  });

  // Render audience in game view
  const audienceSection = document.getElementById('game-audience');
  const audienceList = document.getElementById('game-audience-list');
  const audience = gameState.audience || [];
  if (audience.length > 0) {
    audienceSection.style.display = 'block';
    audienceList.innerHTML = audience.map(a => {
      const kickBtn = `<button class="gp-kick-btn" data-pid="${a.id}">Kick</button>`;
      const votedClass = isVoting && votedSet.has(a.id) ? 'submitted' : '';
      const votedStatus = isVoting && votedSet.has(a.id)
        ? '✅ Voted'
        : '<span class="audience-badge">👁 Audience</span>';
      const emojiHtml = a.emoji ? emojiToImgStr(a.emoji, 'gp-emoji', 16) : '';
      return `
        <div class="game-player-card audience-card ${votedClass}" data-pid="${a.id}">
          <div class="gp-name"><span class="gp-emoji">${emojiHtml}</span>${esc(a.name)}</div>
          <div class="gp-status">${votedStatus}</div>
          ${kickBtn}
        </div>
      `;
    }).join('');
    audienceList.querySelectorAll('.gp-kick-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        socket.emit('kick-player', { roomCode, targetId: btn.dataset.pid });
      });
    });
  } else {
    audienceSection.style.display = 'none';
  }
}

function showGameControls(phase) {
  const showEnd = ['dub', 'playback-ready', 'voting'].includes(phase);
  document.getElementById('end-game-btn').style.display = showEnd ? 'inline-block' : 'none';
  document.getElementById('end-voting-btn').style.display = phase === 'voting' ? 'inline-block' : 'none';
  // Replay Clips only has real dubs to play during VOTING; leaving it visible
  // into the next round's DUB phase played the raw, undubbed clip and emitted a
  // silent pause that froze the recording timer.
  document.getElementById('replay-clips-btn').style.display = phase === 'voting' ? 'inline-block' : 'none';
  const showPause = ['dub', 'playback-ready', 'voting', 'watch'].includes(phase);
  document.getElementById('pause-game-btn').style.display = showPause ? 'inline-block' : 'none';
}

document.getElementById('end-game-btn').addEventListener('click', () => {
  socket.emit('end-game', { roomCode });
});

document.getElementById('end-voting-btn').addEventListener('click', () => {
  socket.emit('end-voting', { roomCode });
});

/* ── Pause ──────────────────────────────────────────── */

document.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' && e.key !== ' ') return;
  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable) return;
  e.preventDefault();
  // Only fire a button that is actually rendered. A hidden screen leaves its
  // children's own `style.display` untouched, so testing that alone let Space
  // click the off-screen playback pause button from the lobby.
  const visible = (el) => !!el && el.getClientRects().length > 0;
  const btn = document.getElementById('pause-game-btn');
  const playbackBtn = document.getElementById('playback-pause-btn');
  const hostPlaybackBtn = document.getElementById('host-playback-pause-btn');
  if (visible(btn)) btn.click();
  else if (visible(playbackBtn)) playbackBtn.click();
  else if (visible(hostPlaybackBtn)) hostPlaybackBtn.click();
});

document.getElementById('pause-game-btn').addEventListener('click', () => {
  const video = document.getElementById('playback-video');
  if (isPaused) {
    document.getElementById('paused-overlay').style.display = 'none';
    updatePauseButtons(false);
    isPaused = false;
    if (!isVotingPlayback) socket.emit('resume-game', { roomCode });
    if (video && video.paused && !video.ended) {
      video.currentTime = 0;
      video.play();
      scheduleHostTransitions();
      monitorPlaybackPosition(video);
    }
    const hostVid = document.getElementById('host-video');
    if (hostVid && hostVid.src && hostVid.paused && !hostVid.ended) {
      hostVid.play();
      scheduleHostPlaybackTransitions();
      if (hostPlaybackRafId) { cancelAnimationFrame(hostPlaybackRafId); hostPlaybackRafId = null; }
      hostPlaybackRafLoop = hostMonitorPlaybackPosition();
      hostPlaybackRafLoop();
    }
  } else {
    document.getElementById('paused-overlay').style.display = 'flex';
    updatePauseButtons(true);
    isPaused = true;
    if (playbackAutoTimer) { clearTimeout(playbackAutoTimer); playbackAutoTimer = null; }
    cancelPlaybackCountdown();
    cancelHostReplayCountdown();
    if (scoreboardCountdown) { clearInterval(scoreboardCountdown); scoreboardCountdown = null; }
    if (playbackRAF) { cancelAnimationFrame(playbackRAF); playbackRAF = null; }
    if (recordingSource) {
      try { recordingSource.stop(); } catch (e) {}
      recordingSource = null;
    }
    if (video && !video.paused) {
      video.pause();
    }
    const hostVid2 = document.getElementById('host-video');
    if (hostVid2 && hostVid2.src && !hostVid2.paused) {
      hostVid2.pause();
      if (hostPlaybackRafId) { cancelAnimationFrame(hostPlaybackRafId); hostPlaybackRafId = null; }
    }
    if (!isVotingPlayback) socket.emit('pause-game', { roomCode });
  }
});

// Resume button inside paused overlay
document.getElementById('resume-game-btn').addEventListener('click', () => {
  document.getElementById('paused-overlay').style.display = 'none';
  updatePauseButtons(false);
  isPaused = false;
  socket.emit('resume-game', { roomCode });
  const video = document.getElementById('playback-video');
  if (video && video.paused && !video.ended) {
    video.currentTime = 0;
    video.play();
    scheduleHostTransitions();
    monitorPlaybackPosition(video);
  }
  const hostVid = document.getElementById('host-video');
  if (hostVid && hostVid.src && hostVid.paused && !hostVid.ended) {
    hostVid.play();
    scheduleHostPlaybackTransitions();
    if (hostPlaybackRafId) { cancelAnimationFrame(hostPlaybackRafId); hostPlaybackRafId = null; }
    hostPlaybackRafLoop = hostMonitorPlaybackPosition();
    hostPlaybackRafLoop();
  }
});

// Pause request modal
document.getElementById('pause-request-yes').addEventListener('click', () => {
  document.getElementById('pause-request-modal').style.display = 'none';
  pendingPauseRequestId = null;
  const btn = document.getElementById('pause-game-btn');
  if (!isPaused) {
    btn.click();
  }
});

document.getElementById('pause-request-no').addEventListener('click', () => {
  document.getElementById('pause-request-modal').style.display = 'none';
  if (pendingPauseRequestId) {
    socket.emit('reject-pause', { roomCode, playerId: pendingPauseRequestId });
    pendingPauseRequestId = null;
  }
});

// Compression modal functions
function showCompressionModal(round, total) {
  document.getElementById('comp-round').textContent = round;
  document.getElementById('comp-total').textContent = total;
  document.getElementById('comp-done').textContent = 0;
  document.getElementById('comp-bar').style.width = '0%';
  document.getElementById('comp-cancel-btn').style.display = 'inline-block';
  document.getElementById('comp-retry-btn').style.display = 'none';
  document.getElementById('comp-status').innerHTML = `<span id="comp-done">0</span> / <span id="comp-total">${total}</span> clips ready`;
  document.getElementById('compression-modal').style.display = 'flex';
}

function updateCompressionModal(progress, done, total) {
  const bar = document.getElementById('comp-bar');
  const doneEl = document.getElementById('comp-done');
  if (done !== undefined) {
    doneEl.textContent = done;
  }
  if (total !== undefined) {
    document.getElementById('comp-total').textContent = total;
  }
  if (progress !== undefined) {
    bar.style.width = `${progress}%`;
  }
}

function hideCompressionModal() {
  document.getElementById('compression-modal').style.display = 'none';
}

function showCompressionFailed(failed) {
  document.getElementById('comp-cancel-btn').style.display = 'inline-block';
  document.getElementById('comp-retry-btn').style.display = 'inline-block';
  document.getElementById('comp-status').innerHTML = `<span style="color:#ff6b6b">${failed.length} clip(s) failed</span>`;
  
  document.getElementById('comp-retry-btn').onclick = () => {
    document.getElementById('comp-retry-btn').style.display = 'none';
    document.getElementById('comp-status').innerHTML = `<span id="comp-done">0</span> / <span id="comp-total">${failed.length}</span> clips ready`;
    document.getElementById('comp-bar').style.width = '0%';
    socket.emit('compression:retry', { roomCode });
  };
}

document.getElementById('comp-cancel-btn').addEventListener('click', () => {
  socket.emit('compression:cancel', { roomCode });
});

/* ── Scoreboard Countdown ───────────────────────── */

let scoreboardPaused = false;
let scoreboardRemaining = 10;

function clearScoreboardCountdown() {
  if (scoreboardCountdown) {
    clearInterval(scoreboardCountdown);
    scoreboardCountdown = null;
  }
  document.getElementById('next-round-countdown').style.display = 'none';
  document.getElementById('pause-countdown-btn').style.display = 'none';
}

function startScoreboardCountdown() {
  const countdownEl = document.getElementById('next-round-countdown');
  const pauseBtn = document.getElementById('pause-countdown-btn');
  const connectedPlayers = gameStateCache.players?.filter(p => p.connected).length || 0;
  const baseSeconds = 10 + Math.max(0, connectedPlayers - 6);
  scoreboardPaused = false;
  scoreboardRemaining = baseSeconds;
  countdownEl.textContent = `Next round in ${scoreboardRemaining}...`;
  countdownEl.style.display = '';
  pauseBtn.style.display = 'inline-block';
  pauseBtn.innerHTML = emojiToImg('⏸');

  if (scoreboardCountdown) clearInterval(scoreboardCountdown);
  scoreboardCountdown = setInterval(() => {
    if (scoreboardPaused) return;
    scoreboardRemaining--;
    countdownEl.textContent = `Next round in ${scoreboardRemaining}...`;
    if (scoreboardRemaining <= 0) {
      clearInterval(scoreboardCountdown);
      scoreboardCountdown = null;
      countdownEl.style.display = 'none';
      pauseBtn.style.display = 'none';
      document.getElementById('next-round-btn').click();
    }
  }, 1000);
}

document.getElementById('pause-countdown-btn').addEventListener('click', () => {
  const btn = document.getElementById('pause-countdown-btn');
  const countdownEl = document.getElementById('next-round-countdown');
  scoreboardPaused = !scoreboardPaused;
  finalScoreboardPaused = !finalScoreboardPaused;
  btn.innerHTML = scoreboardPaused ? emojiToImg('▶') : emojiToImg('⏸');
  if (finalScoreboardCountdown) {
    const label = gameStateCache?.state === 'awards' ? 'Awards' : 'Final scores';
    countdownEl.textContent = finalScoreboardPaused
      ? `⏸ Paused (${finalScoreboardRemaining}s)`
      : `${label} in ${finalScoreboardRemaining}...`;
  } else {
    countdownEl.textContent = scoreboardPaused
      ? `⏸ Paused (${scoreboardRemaining}s)`
      : `Next round in ${scoreboardRemaining}...`;
  }
});

/* ── Final Scoreboard Countdown ───────────────────── */

let finalScoreboardCountdown = null;
let finalScoreboardRemaining = 10;
let finalScoreboardPaused = false;

function clearFinalScoreboardCountdown() {
  if (finalScoreboardCountdown) {
    clearInterval(finalScoreboardCountdown);
    finalScoreboardCountdown = null;
  }
  document.getElementById('next-round-countdown').style.display = 'none';
  document.getElementById('pause-countdown-btn').style.display = 'none';
}

/* ── New Game with Same Players ──────────────────── */

document.getElementById('new-game-btn').addEventListener('click', () => {
    const isSameVideoMode = gameStateCache?.settings?.sameVideoMode;
  const packs = getAllNeededPacks();
  const minDub = parseInt(document.getElementById('set-dub-min').value) || 1000;
  const url = packs.length > 0 ? `/api/clips?packs=${packs.join(',')}&minDub=${minDub}` : `/api/clips?minDub=${minDub}`;
  const settings = getDefaultSettings();
  const avoidSet = getAvoidUsedIds();
  const preferredLen = settings.preferredLengthMs || 0;
  const connectedPlayers = gameStateCache.players.filter(p => p.connected);
  const totalRounds = parseInt(document.getElementById('set-rounds').value) || 3;

  fetch(url)
    .then(r => r.json())
    .then(async clips => {
      const allAssignments = [];
      const blockedIds = new Set();

      if (isSameVideoMode) {
        for (let r = 0; r < totalRounds; r++) {
          const chosen = pickSameVideoClip(clips, avoidSet, blockedIds, preferredLen);
          if (!chosen) {
            await wdAlert(`Not enough available clips for round ${r + 1}`, 'Cannot start game');
            playHostMusic('lobby');
            return;
          }
          blockedIds.add(chosen.clip.id);
          const round = [{ clipId: chosen.clip.id }];
          if (chosen.replay) round[0].replay = true;
          allAssignments.push(round);
        }
      } else {
        for (let r = 0; r < totalRounds; r++) {
          const roundAssignments = assignClipsPerPlayer(clips, connectedPlayers, preferredLen, avoidSet, blockedIds);
          if (!roundAssignments || roundAssignments.length < connectedPlayers.length) {
            await wdAlert(`Not enough available clips for round ${r + 1}`, 'Cannot start game');
            playHostMusic('lobby');
            return;
          }
          for (const a of roundAssignments) blockedIds.add(a.clipId);
          allAssignments.push(roundAssignments);
        }
      }

      playbackQueues = {};
      for (let r = 0; r < allAssignments.length; r++) {
        if (isSameVideoMode) {
          const clipId = allAssignments[r][0].clipId;
          const clip = clips.find(c => c.id === clipId);
          if (clip) {
                playbackQueues[r + 1] = connectedPlayers.map(p => ({
                  playerId: p.id,
                  playerName: p.name,
                  clipId: clip.id,
                  clipName: clip.name,
                  videoUrl: normalizedClipVideoUrl(clip.id),
                  metaUrl: `/api/clips/${encodeURIComponent(clip.id)}/meta`,
                  recordingPath: null,
                  transcriptSegments: null,
                  dubTimings: clip.dubTimings || [],
                }));
          }
        } else {
          availableClips = clips;
          buildPlaybackQueue(allAssignments[r], r + 1);
        }
      }
      setRoundPlayback(1);

      socket.emit('new-game-same-players', { roomCode, allAssignments, settings }, async (res) => {
        if (res?.success) {
          reorderPlaybackQueues(res.playbackOrders);
          setRoundPlayback(1);
          clearScoreboardCountdown();
        } else if (res?.error === 'duplicate_clip') {
          if (gameStateCache && res.usedClipIds) gameStateCache.usedClipIds = res.usedClipIds;
          if (Array.isArray(res.clipPlayHistory)) clipHistory = res.clipPlayHistory;
          const fallbackAll = [];
          const fallbackAvoid = settings.avoidClipRepetition === false
            ? new Set()
            : new Set([...(res.usedClipIds || []), ...(res.clipPlayHistory || [])]);
          const fallbackBlocked = new Set();
          for (let r = 0; r < totalRounds; r++) {
            if (isSameVideoMode) {
              const chosen = pickSameVideoClip(clips, fallbackAvoid, fallbackBlocked, preferredLen);
              if (!chosen) {
                await wdAlert(`Not enough available clips for round ${r + 1}`, 'Cannot start game');
                playHostMusic('lobby');
                return;
              }
              fallbackBlocked.add(chosen.clip.id);
              const round = [{ clipId: chosen.clip.id }];
              if (chosen.replay) round[0].replay = true;
              fallbackAll.push(round);
            } else {
              const fallback = assignClipsPerPlayer(clips, connectedPlayers, preferredLen, fallbackAvoid, fallbackBlocked);
              if (!fallback || fallback.length < connectedPlayers.length) {
                await wdAlert(`Not enough available clips for round ${r + 1}`, 'Cannot start game');
                playHostMusic('lobby');
                return;
              }
              for (const a of fallback) fallbackBlocked.add(a.clipId);
              fallbackAll.push(fallback);
            }
          }
          playbackQueues = {};
          for (let r = 0; r < fallbackAll.length; r++) {
            if (isSameVideoMode) {
              const clipId = fallbackAll[r][0].clipId;
              const clip = clips.find(c => c.id === clipId);
              if (clip) {
                playbackQueues[r + 1] = connectedPlayers.map(p => ({
                  playerId: p.id,
                  playerName: p.name,
                  clipId: clip.id,
                  clipName: clip.name,
                  videoUrl: normalizedClipVideoUrl(clip.id),
                  metaUrl: `/api/clips/${encodeURIComponent(clip.id)}/meta`,
                  recordingPath: null,
                  transcriptSegments: null,
                  dubTimings: clip.dubTimings || [],
                }));
              }
            } else {
              buildPlaybackQueue(fallbackAll[r], r + 1);
            }
          }
          setRoundPlayback(1);
          socket.emit('new-game-same-players', { roomCode, allAssignments: fallbackAll, settings }, (res2) => {
            if (res2?.success) {
              reorderPlaybackQueues(res2.playbackOrders);
              setRoundPlayback(1);
              clearScoreboardCountdown();
            } else if (res2?.error === 'cancelled') {
              // Superseded by a cancel/new flow; that flow owns the UI now.
            } else {
              document.getElementById('start-error').textContent = res2?.error || 'Failed to start';
              playHostMusic('lobby');
            }
          });
        } else if (res?.error === 'cancelled') {
          // Superseded by a cancel/new flow; that flow owns the UI now.
        } else {
          document.getElementById('start-error').textContent = res?.error || 'Failed to start';
          playHostMusic('lobby');
        }
      });
    });
});

document.getElementById('reset-server-btn').addEventListener('click', async () => {
  if (!(await wdConfirm('Reset server? All games will end and players will be returned to the join screen.', 'Reset server'))) return;
  const secret = await ensureHostSecret();
  if (!secret) return wdAlert('Could not authenticate with the host server.', 'Reset failed');
  socket.emit('reset-server', { secret });
});

document.getElementById('shutdown-server-btn').addEventListener('click', async () => {
  if (!(await wdConfirm('Shut down the server? This will end the game for all players.', 'Shut down server'))) return;
  const secret = await ensureHostSecret();
  if (!secret) return wdAlert('Could not authenticate with the host server.', 'Shut down failed');
  socket.emit('shutdown-server', { roomCode, secret });
});

function refreshPlayersModalIfOpen() {
  const modal = document.getElementById('players-modal');
  if (modal && modal.style.display === 'flex') {
    renderPlayersModal();
  }
}

function renderPlayersModal() {
  const list = document.getElementById('players-modal-list');
  if (!gameStateCache) return;
  const allPlayers = gameStateCache.players.filter(p => p.id !== gameStateCache.hostId);
  const audience = gameStateCache.audience || [];
  list.innerHTML = allPlayers.map(p => {
    const statusText = p.connected ? '' : ' <span class="pme-disconnected">(Disconnected)</span>';
    return `
      <div class="player-modal-entry ${p.connected ? '' : 'pme-entry-disconnected'}">
        <span class="pme-name">${esc(p.name)}${statusText}</span>
        <button class="btn btn-sm btn-danger pme-kick" data-pid="${p.id}">Kick</button>
      </div>
    `;
  }).join('');
  if (audience.length > 0) {
    list.innerHTML += `<div class="pme-separator">👁 Audience</div>`;
    list.innerHTML += audience.map(a => {
      const statusText = a.connected ? '' : ' <span class="pme-disconnected">(Disconnected)</span>';
      return `
        <div class="player-modal-entry ${a.connected ? 'pme-audience' : 'pme-entry-disconnected'}">
          <span class="pme-name">${esc(a.name)}${statusText}</span>
          <button class="btn btn-sm btn-danger pme-kick" data-pid="${a.id}">Kick</button>
        </div>
      `;
    }).join('');
  }
  list.querySelectorAll('.pme-kick').forEach(btn => {
    btn.addEventListener('click', () => {
      socket.emit('kick-player', { roomCode, targetId: btn.dataset.pid });
    });
  });
}

document.getElementById('players-btn').addEventListener('click', () => {
  renderPlayersModal();
  document.getElementById('players-modal').style.display = 'flex';
});

/* ── Host Playback (Web Audio API) ────────────────── */

let playbackRecordingBuffer = null;
let playbackSubtitleSegments = [];
let recordingGain = null;

function onPlaybackActivity() { showPlaybackControls(); }
function onPlaybackBlur() { hidePlaybackControls(); clearTimeout(playbackControlsTimeout); }

function getRecordingBuffer(recordingPath) {
  if (recordingBufferCache.has(recordingPath)) return recordingBufferCache.get(recordingPath);
  if (!audioCtx) return Promise.resolve(null);
  const p = fetch(recordingPath)
    .then(r => r.arrayBuffer())
    .then(buf => audioCtx.decodeAudioData(buf))
    .catch(() => null);
  recordingBufferCache.set(recordingPath, p);
  return p;
}

function recordingBufferWithTimeout(promise, ms) {
  return Promise.race([promise, new Promise(resolve => setTimeout(() => resolve(null), ms))]);
}

function preloadRecordingBuffers() {
  const video = document.getElementById('playback-video');
  if (!video) return;
  if (!audioCtx) {
    try {
      const graph = PlaybackEngine.ensureAudioGraph(video, {
        volumeId: 'playback-volume',
        boostId: 'game-boost',
      });
      audioCtx = graph.audioCtx;
      recordingGain = graph.recordingGain;
    } catch (e) {
      return;
    }
  }
  for (const item of playbackQueue) {
    if (item.recordingPath) getRecordingBuffer(item.recordingPath);
  }
}

function startHostPlayback() {
  showScreen('screen-playback');
  playbackIndex = -1;
  document.addEventListener('mousemove', onPlaybackActivity, { passive: true });
  document.addEventListener('keydown', onPlaybackActivity);
  document.addEventListener('mousedown', onPlaybackActivity);
  window.addEventListener('blur', onPlaybackBlur);
  showPlaybackControls();
  playNextClip();
}

function playNextClip() {
  if (playbackIndex >= 0 && playbackQueue[playbackIndex]) {
    const volume = parseFloat(document.getElementById('playback-volume')?.value || 1);
    playbackQueue[playbackIndex]._savedVolumes = {
      playbackVolume: volume,
      recordingVolume: volume,
      gameBoost: document.getElementById('game-boost')?.checked || false,
    };
  }
  playbackIndex++;
  if (playbackIndex >= playbackQueue.length) {
    if (isVotingPlayback) {
      playbackIndex = 0;
      document.getElementById('playback-progress').textContent = 'Replay mode — clips will loop';
    } else {
      document.getElementById('playback-replay-btn').style.display = 'none';
      endHostPlayback();
      return;
    }
  }

  const item = playbackQueue[playbackIndex];
  if (!item) { playNextClip(); return; }

  if (playbackRAF) cancelAnimationFrame(playbackRAF);
  if (recordingSource) {
    try { recordingSource.stop(); } catch (e) {}
    recordingSource = null;
  }
  playbackRecordingBuffer = null;
  playbackSubtitleSegments = [];
  document.getElementById('playback-subtitles').innerHTML = '';

  document.getElementById('game-round').textContent = `Round ${gameStateCache?.currentRound || '?'}`;
  document.getElementById('playback-progress').textContent = `${playbackIndex + 1} / ${playbackQueue.length}`;

  document.getElementById('playback-back-btn').style.display = playbackIndex > 0 ? 'inline-block' : 'none';
  document.getElementById('playback-replay-btn').style.display = 'none';
  document.getElementById('playback-export-btn').style.display = 'none';

  currentDubTimings = item.dubTimings;
  const video = document.getElementById('playback-video');

  const clip = availableClips.find(c => c.id === item.clipId);

  const packId = clip?.packId || item.packName || '';
  const pack = allPacks.find(p => p.id === packId);
  document.getElementById('game-phase').textContent = pack?.name || packId || '';

  // Set up audio graph ONCE and reuse across clips.
  const graph = PlaybackEngine.ensureAudioGraph(video, {
    volumeId: 'playback-volume',
    boostId: 'game-boost',
  });
  audioCtx = graph.audioCtx;
  recordingGain = graph.recordingGain;

  // Load subtitles (server-side parsed via buildPlaybackQueueData)
  const srtPromise = Promise.resolve(item.subtitleSegments || []);

  // Pre-fetch recording buffer before starting playback so the first
  // dub segment never plays without the recording overlay.
  const recordingPromise = item.recordingPath
    ? getRecordingBuffer(item.recordingPath)
    : Promise.resolve(null);

  // Pre-fetch clip meta for volume normalization
  const metaPromise = item.metaUrl
    ? fetch(item.metaUrl).then(r => r.json()).catch(() => ({}))
    : Promise.resolve({});

  video.classList.add('loading');

  // Invalidate any pending load from a previous playNextClip() call.
  playbackGeneration++;
  const myGeneration = playbackGeneration;
  if (playbackLoadTimeout) { clearTimeout(playbackLoadTimeout); playbackLoadTimeout = null; }
  if (playbackCanPlayHandler) {
    video.removeEventListener('canplay', playbackCanPlayHandler);
    playbackCanPlayHandler = null;
  }

  let canPlayResolve;
  const canPlay = new Promise(resolve => { canPlayResolve = resolve; });
  playbackCanPlayHandler = () => { playbackCanPlayHandler = null; canPlayResolve(); };
  video.addEventListener('canplay', playbackCanPlayHandler, { once: true });

  const videoTimeout = new Promise(resolve => {
    playbackLoadTimeout = setTimeout(() => { playbackLoadTimeout = null; resolve(); }, 10000);
  });

  video.src = item.videoUrl;
  video.load();

  Promise.all([srtPromise, recordingPromise, metaPromise]).then(([subtitles, recordingBuf, meta]) => {
    if (myGeneration !== playbackGeneration) return;
    playbackSubtitleSegments = subtitles;
    playbackRecordingBuffer = recordingBuf;
    if (recordingBuf && item.recordingPath) {
      document.getElementById('playback-export-btn').style.display = 'inline-block';
    }
  }).catch(() => {});

  // Don't start playback until BOTH the video is ready to play AND the
  // recording buffer is decoded. Without this, a slow decode can leave the
  // first dub segment silent (recording starts later or never).
  Promise.all([
    Promise.race([canPlay, videoTimeout]),
    recordingBufferWithTimeout(recordingPromise, 5000),
  ]).then(([_, recordingBuf]) => {
    if (myGeneration !== playbackGeneration) return;
    video.classList.remove('loading');
    playbackRecordingBuffer = recordingBuf;
    video.play().catch(() => {});
    scheduleHostTransitions();
    monitorPlaybackPosition(video);
  });
}

function scheduleHostTransitions() {
  const video = document.getElementById('playback-video');
  if (!video) return;
  PlaybackEngine.scheduleDubMuting(video, currentDubTimings);
}

function monitorPlaybackPosition(video) {
  const subtitlesEl = document.getElementById('playback-subtitles');
  let lastDubActive = false;
  let recordingStartOffset = 0; // cumulative ms of prior dubs

  function getDubStartOffset(currentDubStartMs) {
    let offset = 0;
    for (const d of currentDubTimings) {
      if (d.startMs >= currentDubStartMs) break;
      offset += d.durationMs;
    }
    return offset / 1000; // convert to seconds for AudioBufferSourceNode.start()
  }

  function startRecording(buffer, dub) {
    const { audioCtx: ctx, recordingGain: recGain } = PlaybackEngine.ensureAudioGraph(video, {
      volumeId: 'playback-volume',
      boostId: 'game-boost',
    });
    audioCtx = ctx;
    recordingGain = recGain;
    recordingSource = audioCtx.createBufferSource();
    recordingSource.buffer = buffer;
    recordingSource.connect(recordingGain);
    const offsetSec = getDubStartOffset(dub.startMs);
    // Guard against offset exceeding recording duration
    const safeOffset = Math.min(offsetSec, buffer.duration - 0.01);
    const remainingDuration = buffer.duration - safeOffset;
    recordingSource.start(0, safeOffset, remainingDuration);
  }

  let pendingDubStart = false;

  function check() {
    if (video.paused || video.ended) {
      const item = playbackQueue[playbackIndex];
      if (item && video.ended && !playbackAutoTimer) {
        const nextIndex = playbackIndex + 1;
        const isLast = nextIndex >= playbackQueue.length;
        subtitlesEl.innerHTML = '';
        document.getElementById('playback-replay-btn').style.display = 'inline-block';
        if (isLast) {
          if (isVotingPlayback) {
            const progressEl = document.getElementById('playback-progress');
            progressEl.textContent = 'All clips replayed — use Back or Replay';
          } else {
            endHostPlayback();
          }
        } else {
          video.classList.add('loading');
          const countdownEl = document.getElementById('playback-countdown');
          const countdownNumber = document.getElementById('playback-countdown-number');
          countdownEl.style.display = 'flex';
          countdownNumber.textContent = '3';
          const progressEl = document.getElementById('playback-progress');
          progressEl.textContent = `${playbackIndex + 1} / ${playbackQueue.length} — Starting in 3`;
          let count = 3;
          playbackAutoTimer = setInterval(() => {
            count--;
            if (count > 0) {
              countdownNumber.textContent = count;
              progressEl.textContent = `${playbackIndex + 1} / ${playbackQueue.length} — Starting in ${count}`;
            } else {
              clearInterval(playbackAutoTimer);
              playbackAutoTimer = null;
              countdownEl.style.display = 'none';
              playNextClip();
            }
          }, 1000);
        }
      }
      return;
    }

    const ct = video.currentTime * 1000;
    let dubActive = false;
    let currentDub = null;

    for (const dub of currentDubTimings) {
      if (ct >= dub.startMs && ct <= dub.endMs) {
        dubActive = true;
        currentDub = dub;
        break;
      }
    }

    // Drift correction: re-schedule if AudioContext clock drifted from video position
    PlaybackEngine.checkDrift(video, currentDubTimings, scheduleHostTransitions);

    // Start/stop recording with correct offset
    if (dubActive && !lastDubActive && currentDub) {
      if (playbackRecordingBuffer) {
        startRecording(playbackRecordingBuffer, currentDub);
      } else {
        // Recording not decoded yet — don't consume the dub edge. Mark the
        // start as pending so we begin mid-dub once the buffer arrives.
        pendingDubStart = true;
      }
    } else if (!dubActive && lastDubActive && recordingSource) {
      try { recordingSource.stop(); } catch (e) {}
      recordingSource = null;
    }

    // Buffer arrived while we were already inside a dub — start mid-dub
    // using the offset machinery so playback stays in sync.
    if (dubActive && pendingDubStart && playbackRecordingBuffer) {
      pendingDubStart = false;
      startRecording(playbackRecordingBuffer, currentDub);
    }

    if (!dubActive) pendingDubStart = false;

    lastDubActive = dubActive;

    // Subtitles — always show player name during dubs, never transcribed text
    PlaybackEngine.renderSubtitleOverlay(subtitlesEl, playbackSubtitleSegments, ct, {
      getDubLabel: () => `[${PlaybackEngine.esc(playbackQueue[playbackIndex]?.playerName || 'Player')}]`,
      stripSpeakers: true,
    });

    playbackRAF = requestAnimationFrame(check);
  }

  playbackRAF = requestAnimationFrame(check);
}

function endHostPlayback() {
  if (playbackIndex >= 0 && playbackQueue[playbackIndex]) {
    const volume = parseFloat(document.getElementById('playback-volume')?.value || 1);
    playbackQueue[playbackIndex]._savedVolumes = {
      playbackVolume: volume,
      recordingVolume: volume,
      gameBoost: document.getElementById('game-boost')?.checked || false,
    };
  }
  if (playbackAutoTimer) { clearTimeout(playbackAutoTimer); playbackAutoTimer = null; }
  if (playbackLoadTimeout) { clearTimeout(playbackLoadTimeout); playbackLoadTimeout = null; }
  cancelPlaybackCountdown();
  if (playbackRAF) cancelAnimationFrame(playbackRAF);
  if (playbackCanPlayHandler) {
    const video = document.getElementById('playback-video');
    if (video) video.removeEventListener('canplay', playbackCanPlayHandler);
    playbackCanPlayHandler = null;
  }
  playbackGeneration++;
  if (recordingSource) {
    try { recordingSource.stop(); } catch (e) {}
    recordingSource = null;
  }
  const video = document.getElementById('playback-video');
  if (video) {
    video.pause();
    PlaybackEngine.cancelScheduledMuting(video);
  }
  // Keep AudioContext open across playback so replay works smoothly.
  // It will be closed when the game ends or the host disconnects.
  if (isVotingPlayback) {
    // Voting is already open — just clean up the current playback, don't end the phase
    return;
  }
  clearTimeout(playbackControlsTimeout);
  document.removeEventListener('mousemove', onPlaybackActivity);
  document.removeEventListener('keydown', onPlaybackActivity);
  document.removeEventListener('mousedown', onPlaybackActivity);
  window.removeEventListener('blur', onPlaybackBlur);
  socket.emit('end-playback', { roomCode });
}

function cancelPlaybackCountdown() {
  const countdownEl = document.getElementById('playback-countdown');
  if (countdownEl) countdownEl.style.display = 'none';
  const video = document.getElementById('playback-video');
  if (video) video.classList.remove('loading');
}

function hidePlaybackVotingStatus() {
  document.getElementById('playback-voting-status').style.display = 'none';
  document.getElementById('playback-back-to-voting-btn').style.display = 'none';
  document.getElementById('playback-end-voting-btn').style.display = 'none';
  document.getElementById('playback-end-game-btn').style.display = 'none';
}

function showPlaybackVotingStatus() {
  document.getElementById('playback-voting-status').style.display = 'flex';
  document.getElementById('playback-back-to-voting-btn').style.display = 'inline-block';
  document.getElementById('playback-end-voting-btn').style.display = 'inline-block';
  document.getElementById('playback-end-game-btn').style.display = 'inline-block';
}

// Replay Clips button (on screen-game, visible during voting)
document.getElementById('replay-clips-btn').addEventListener('click', () => {
  if (gameStateCache?.state !== 'voting' || isVotingPlayback) return;
  shutdownAllAudio();
  isVotingPlayback = true;
  socket.emit('pause-game', { roomCode, silent: true });
  showPlaybackVotingStatus();
  startHostPlayback();
});

// Back to Voting button (on playback screen, visible during voting replay)
document.getElementById('playback-back-to-voting-btn').addEventListener('click', () => {
  isVotingPlayback = false;
  hidePlaybackVotingStatus();
  // Stop playback
  if (playbackAutoTimer) { clearTimeout(playbackAutoTimer); playbackAutoTimer = null; }
  cancelPlaybackCountdown();
  if (playbackRAF) cancelAnimationFrame(playbackRAF);
  if (recordingSource) {
    try { recordingSource.stop(); } catch (e) {}
    recordingSource = null;
  }
  const video = document.getElementById('playback-video');
  if (video) {
    video.pause();
    PlaybackEngine.cancelScheduledMuting(video);
  }
  clearTimeout(playbackControlsTimeout);
  document.removeEventListener('mousemove', onPlaybackActivity);
  document.removeEventListener('keydown', onPlaybackActivity);
  document.removeEventListener('mousedown', onPlaybackActivity);
  window.removeEventListener('blur', onPlaybackBlur);
  socket.emit('resume-game', { roomCode });
  showScreen('screen-game');
  playHostMusic('voting');
});

document.getElementById('playback-end-voting-btn').addEventListener('click', () => {
  playHostMusic('voting');
  socket.emit('end-voting', { roomCode });
});

document.getElementById('playback-end-game-btn').addEventListener('click', () => {
  socket.emit('end-game', { roomCode });
});

document.getElementById('playback-replay-btn').addEventListener('click', () => {
  const video = document.getElementById('playback-video');
  if (playbackAutoTimer) { clearTimeout(playbackAutoTimer); playbackAutoTimer = null; }
  cancelPlaybackCountdown();
  if (playbackRAF) cancelAnimationFrame(playbackRAF);
  if (recordingSource) {
    try { recordingSource.stop(); } catch (e) {}
    recordingSource = null;
  }
  video.currentTime = 0;
  video.play();
  scheduleHostTransitions();
  monitorPlaybackPosition(video);
});

document.getElementById('playback-export-btn').addEventListener('click', () => {
  const item = playbackQueue[playbackIndex];
  if (!item || !item.recordingPath || !item.dubTimings) return;
  const btn = document.getElementById('playback-export-btn');
  exportSubmission(item, btn);
});

document.getElementById('playback-back-btn').addEventListener('click', () => {
  if (playbackIndex <= 0) return;
  if (playbackAutoTimer) { clearTimeout(playbackAutoTimer); playbackAutoTimer = null; }
  cancelPlaybackCountdown();
  if (playbackRAF) cancelAnimationFrame(playbackRAF);
  if (recordingSource) {
    try { recordingSource.stop(); } catch (e) {}
    recordingSource = null;
  }
  playbackIndex = Math.max(-1, playbackIndex - 2);
  playNextClip();
});

document.getElementById('playback-volume').addEventListener('input', (e) => {
  const hostSlider = document.getElementById('host-playback-volume');
  if (hostSlider) hostSlider.value = e.target.value;
  const video = document.getElementById('playback-video');
  if (video) {
    PlaybackEngine.setVolume(video, parseFloat(e.target.value));
    scheduleHostTransitions();
  }
});

document.getElementById('game-boost').addEventListener('change', (e) => {
  const hostBoost = document.getElementById('host-game-boost');
  if (hostBoost) hostBoost.checked = e.target.checked;
  PlaybackEngine.setBoostEnabled(e.target.checked);
});

document.getElementById('playback-skip-btn').addEventListener('click', () => {
  if (playbackAutoTimer) { clearTimeout(playbackAutoTimer); playbackAutoTimer = null; }
  cancelPlaybackCountdown();
  if (playbackRAF) cancelAnimationFrame(playbackRAF);
  if (recordingSource) {
    try { recordingSource.stop(); } catch (e) {}
    recordingSource = null;
  }
  playNextClip();
});

document.getElementById('playback-pause-btn').addEventListener('click', () => {
  const video = document.getElementById('playback-video');
  if (isPaused) {
    document.getElementById('paused-overlay').style.display = 'none';
    updatePauseButtons(false);
    isPaused = false;
    if (!isVotingPlayback) socket.emit('resume-game', { roomCode });
    cancelPlaybackCountdown();
    video.currentTime = 0;
    video.play();
    scheduleHostTransitions();
    monitorPlaybackPosition(video);
  } else {
    document.getElementById('paused-overlay').style.display = 'flex';
    updatePauseButtons(true);
    isPaused = true;
    if (playbackAutoTimer) { clearTimeout(playbackAutoTimer); playbackAutoTimer = null; }
    cancelPlaybackCountdown();
    if (playbackRAF) { cancelAnimationFrame(playbackRAF); playbackRAF = null; }
    if (recordingSource) {
      try { recordingSource.stop(); } catch (e) {}
      recordingSource = null;
    }
    video.pause();
    if (!isVotingPlayback) socket.emit('pause-game', { roomCode });
  }
});

/* ── Voting ────────────────────────────────────────── */

// Voting is handled on the player side. The host just monitors.

/* ── Results ──────────────────────────────────────── */

function getBonusEmoji(bonusType) {
  switch (bonusType) {
    case 'wtf': return '😡';
    case 'eww': return '🤢';
    case 'love': return '❤️';
    default: return '';
  }
}

function repeatEmoji(emoji, count) {
  return Array.from({ length: count }, () => `<span class="emoji-stack">${emojiToImgStr(emoji)}</span>`).join('');
}

function renderEmojiTotals(totals) {
  if (!totals) return '';
  const parts = [];
  if (totals.best > 0) parts.push(repeatEmoji('⭐', totals.best));
  if (totals.wtf > 0) parts.push(repeatEmoji('😡', totals.wtf));
  if (totals.eww > 0) parts.push(repeatEmoji('🤢', totals.eww));
  if (totals.love > 0) parts.push(repeatEmoji('❤️', totals.love));
  return parts.join(' ');
}

function getExplosionEmojis(winnerIds, gameState) {
  const merged = { best: 0, wtf: 0, eww: 0, love: 0 };
  for (const id of winnerIds) {
    const t = gameState.playerEmojiTotals?.[id];
    if (t) {
      merged.best += t.best || 0;
      merged.wtf += t.wtf || 0;
      merged.eww += t.eww || 0;
      merged.love += t.love || 0;
    }
  }
  const emojis = [];
  for (let i = 0; i < merged.best; i++) emojis.push('⭐');
  for (let i = 0; i < merged.wtf; i++) emojis.push('😡');
  for (let i = 0; i < merged.eww; i++) emojis.push('🤢');
  for (let i = 0; i < merged.love; i++) emojis.push('❤️');
  return emojis;
}

function explodeEmojiTotals(winnerIds, gameState) {
  const emojis = getExplosionEmojis(winnerIds, gameState);
  if (!emojis.length) return;

  const container = document.createElement('div');
  container.className = 'emoji-explosion-container';
  document.body.appendChild(container);

  emojis.forEach((emoji, i) => {
    const el = document.createElement('span');
    el.className = 'emoji-particle';
    el.innerHTML = emojiToImgStr(emoji);

    const angle = (Math.PI * 2 * i) / emojis.length + (Math.random() - 0.5) * 0.5;
    const distance = 60 + Math.random() * 20;
    const tx = Math.cos(angle) * distance;
    const ty = Math.sin(angle) * distance;

    el.style.setProperty('--tx', tx + 'vmax');
    el.style.setProperty('--ty', ty + 'vmax');
    el.style.setProperty('--scale-end', (2.5 + Math.random() * 2).toFixed(2));
    el.style.setProperty('--delay', (Math.random() * 0.15).toFixed(3) + 's');

    container.appendChild(el);
  });

  setTimeout(() => container.remove(), 2700);
}

const scoreCountFrames = new Map();

function cancelScoreCountUps() {
  for (const frame of scoreCountFrames.values()) cancelAnimationFrame(frame);
  scoreCountFrames.clear();
}

function countUpNumber(el, target, { from = 0, duration = 700 } = {}) {
  if (!el) return;
  const existing = scoreCountFrames.get(el);
  if (existing) cancelAnimationFrame(existing);
  scoreCountFrames.delete(el);

  const total = Math.max(0, Math.floor(target) || 0);
  const start = Math.max(0, Math.floor(from) || 0);
  if (total <= start) {
    el.textContent = String(total);
    return;
  }

  const startedAt = performance.now();
  el.textContent = String(start);
  function frame(now) {
    const t = Math.min(1, (now - startedAt) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = String(Math.round(start + (total - start) * eased));
    if (t < 1) {
      scoreCountFrames.set(el, requestAnimationFrame(frame));
    } else {
      el.textContent = String(total);
      scoreCountFrames.delete(el);
    }
  }
  scoreCountFrames.set(el, requestAnimationFrame(frame));
}

function animateScoreboard(scoreboardEl, playerCount, onWinnerReveal) {
  cancelScoreCountUps();
  const rows = scoreboardEl.querySelectorAll('.score-row');
  rows.forEach((row, i) => {
    const reverseIdx = rows.length - 1 - i;
    setTimeout(() => {
      row.classList.add('visible');
      const scoreEl = row.querySelector('.score');
      if (scoreEl) {
        const target = parseInt(scoreEl.dataset.target ?? scoreEl.textContent, 10) || 0;
        const from = parseInt(scoreEl.dataset.from ?? '0', 10) || 0;
        countUpNumber(scoreEl, target, { from });
      }
      if (i === 0 && onWinnerReveal) {
        setTimeout(onWinnerReveal, 500);
      }
    }, reverseIdx * 1000);
  });
}

function showRoundResults(results, gameState, votingSkipped) {
  document.getElementById('results-round-host').textContent = `Round ${results.round} Results`;
  const content = document.getElementById('results-content-host');
  const scoreboard = document.getElementById('scoreboard-host');

  content.innerHTML = '';
  scoreboard.innerHTML = '';

  const isFinalRound = gameState.currentRound >= gameState.totalRounds;
  const validPlayerIds = new Set(gameState.players.filter(p => p.connected).map(p => p.id));

  if (votingSkipped) {
    if (isFinalRound) {
      content.innerHTML = '<p class="voting-skipped-msg">Thanks for playing!</p>';
      setTimeout(() => { socket.emit('next-round', { roomCode }); }, 3000);
    } else {
      content.innerHTML = '<p class="voting-skipped-msg">Next round starting...</p>';
    }
    scoreboard.style.display = 'none';
    document.getElementById('next-round-btn').style.display = 'none';
    document.getElementById('end-game-results-btn').style.display = 'none';
    return;
  }

  const sortedPlayers = Object.entries(results.playerPoints).sort((a, b) => b[1] - a[1]);

  // Count Best votes per player
  const bestCounts = {};
  for (const v of results.voteDetails) {
    if (v.bestPlayerId) {
      bestCounts[v.bestPlayerId] = (bestCounts[v.bestPlayerId] || 0) + 1;
    }
  }

  // Same-video mode: every submission is the same clip, so show its thumbnail once.
  const isSameVideoResults = !!(gameStateCache?.settings?.sameVideoMode);
  if (isSameVideoResults) {
    const sharedClipId = Object.values(results.playerClips || {}).find(Boolean);
    if (sharedClipId) {
      const shared = document.createElement('div');
      shared.className = 'results-shared-clip';
      shared.innerHTML = `<img src="/api/clips/${encodeURIComponent(sharedClipId)}/thumbnail?raw=1" alt="" class="rd-thumb rd-thumb-shared">`;
      content.appendChild(shared);
    }
  }

  for (const [pid, points] of sortedPlayers) {
    if (!validPlayerIds.has(pid)) continue;
    const player = gameState.players.find(p => p.id === pid);
    const clipId = results.playerClips?.[pid];
    const bonusVotes = results.voteDetails.filter(v => v.bonusPlayerId === pid);
    const bonusEmojis = bonusVotes.map(v => getBonusEmoji(v.bonusType)).filter(Boolean).map(e => `<span class="emoji-stack">${emojiToImgStr(e)}</span>`).join('');
    const bestCount = bestCounts[pid] || 0;
    const bestStars = bestCount > 0 ? repeatEmoji('⭐', bestCount) : '';
    const detail = document.createElement('div');
    detail.className = 'results-detail';
    const emojiHtml = [bestStars, bonusEmojis].filter(Boolean).join(' ');

    const q = playbackQueues[gameState.currentRound] || [];
    const qi = q.find(x => x.playerId === pid);
    const exportBtn = (qi && qi.recordingPath)
      ? `<button class="btn btn-sm btn-secondary export-sub-btn" data-pid="${pid}" data-round="${gameState.currentRound}" title="Save as MP4">${emojiToImgStr('💾')}</button>`
      : '';

    const thumbHtml = isSameVideoResults ? '' : `<img src="/api/clips/${encodeURIComponent(clipId || '')}/thumbnail?raw=1" alt="" class="rd-thumb">`;
    detail.innerHTML = `
      <div class="rd-header">${thumbHtml}<span class="gp-emoji">${player?.emoji ? emojiToImgStr(player.emoji, 'gp-emoji', 16) : ''}</span>${esc(player?.name || 'Unknown')}${exportBtn}</div>
      <div class="rd-points">${emojiHtml || '—'}</div>
    `;
    content.appendChild(detail);
  }

  if (!isFinalRound) {
    const validScores = results.scores.filter(p => validPlayerIds.has(p.id));
    const topRoundScore = validScores[0]?.score ?? 0;
    let roundRank = 1;
    validScores.forEach((p, i) => {
      if (i > 0 && p.score < validScores[i - 1].score) roundRank = i + 1;
      const row = document.createElement('div');
      row.className = 'score-row' + (p.score === topRoundScore ? ' first-place' : '');
      const sp = gameState.players.find(x => x.id === p.id);
      const priorScore = Math.max(0, p.score - (results.playerPoints[p.id] || 0));
      row.innerHTML = `
        <span class="rank">#${roundRank}</span>
        <span class="name"><span class="gp-emoji">${sp?.emoji ? emojiToImgStr(sp.emoji, 'gp-emoji', 16) : ''}</span>${esc(p.name)}</span>
        <span class="score" data-from="${priorScore}" data-target="${p.score}">${p.score}</span>
      `;
      scoreboard.appendChild(row);
    });
    scoreboard.style.display = '';
    animateScoreboard(scoreboard, validScores.length);
    startScoreboardCountdown();
  } else {
    scoreboard.style.display = 'none';
    const nextRoundBtn = document.getElementById('next-round-btn');
    nextRoundBtn.textContent = 'View Awards';
    nextRoundBtn.style.display = 'inline-block';
    startAwardsCountdown();
  }

  document.getElementById('end-game-results-btn').style.display = 'inline-block';

  const container = document.getElementById('results-content-host')?.closest('.screen');
  if (container) container.scrollTop = 0;
}

document.getElementById('next-round-btn').addEventListener('click', () => {
  clearScoreboardCountdown();
  clearFinalScoreboardCountdown();
  const nextRound = (gameStateCache?.currentRound || 0) + 1;
  setRoundPlayback(nextRound);

  socket.emit('next-round', { roomCode }, (res) => {
    if (res?.success) {
      // ok — round transitions via dub-phase event
    } else if (res?.error === 'compression_failed') {
      // Compression for this round failed at game start; server will emit compression:failed
    } else {
      document.getElementById('next-round-btn').style.display = 'none';
    }
  });
});

document.getElementById('end-game-results-btn').addEventListener('click', () => {
  fadeAndThen(() => {
    clearScoreboardCountdown();
    clearFinalScoreboardCountdown();
    socket.emit('end-game', { roomCode });
  });
});

document.getElementById('results-content-host').addEventListener('click', (e) => {
  const btn = e.target.closest('.export-sub-btn');
  if (!btn) return;
  const pid = btn.dataset.pid;
  const round = parseInt(btn.dataset.round, 10);
  const q = playbackQueues[round] || [];
  const qi = q.find(x => x.playerId === pid);
  if (!qi || !qi.recordingPath) return;
  btn.innerHTML = emojiToImg('⏳');
  btn.disabled = true;
  exportSubmission(qi, btn);
});

/* ── Awards ──────────────────────────────────────── */

let awardsTimeout = null;
let sfxAudioCtx = null;

async function ensureSfxAudioCtx() {
  if (!sfxAudioCtx || sfxAudioCtx.state === 'closed') {
    sfxAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
  }
  if (sfxAudioCtx.state === 'suspended') {
    await Promise.race([
      sfxAudioCtx.resume().catch(() => {}),
      new Promise(r => setTimeout(r, 300)),
    ]);
  }
  return sfxAudioCtx;
}

function primeAudioContexts() {
  ensureSfxAudioCtx().catch(() => {});
}

['pointerdown', 'keydown'].forEach(evt => {
  window.addEventListener(evt, primeAudioContexts, { once: true });
});

function truncateAudioBuffer(ctx, buffer, maxDuration) {
  if (buffer.duration <= maxDuration) return buffer;
  const sampleRate = buffer.sampleRate;
  const maxSamples = Math.floor(sampleRate * maxDuration);
  const truncated = ctx.createBuffer(buffer.numberOfChannels, maxSamples, sampleRate);
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const src = buffer.getChannelData(ch);
    const dst = truncated.getChannelData(ch);
    for (let i = 0; i < maxSamples; i++) dst[i] = src[i];
  }
  return truncated;
}

function shuffleSounds(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function playAwardSound(type, soundEffects) {
  const pool = soundEffects?.[type];
  if (!pool) return;
  const ctx = await ensureSfxAudioCtx();
  const candidates = [
    ...(pool.audience?.length ? shuffleSounds(pool.audience) : []),
    ...(pool.stock?.length ? shuffleSounds(pool.stock) : []),
  ];
  for (const url of candidates) {
    try {
      const buf = await (await fetch(url)).arrayBuffer();
      const decoded = await ctx.decodeAudioData(buf);
      const buffer = truncateAudioBuffer(ctx, decoded, 2.4);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.onended = () => {
        const i = awardSfxSources.indexOf(source);
        if (i !== -1) awardSfxSources.splice(i, 1);
      };
      awardSfxSources.push(source);
      source.start();
      return;
    } catch (e) {
      console.warn('[award-sfx] failed to play ' + url, e);
    }
  }
}

let winnerSongSource = null;
let musicCatalog = null;
let musicSource = null;
let musicGain = null;
let musicGen = 0;
let musicFading = false;
let musicFadeTimer = null;
let musicLastTrack = {};
let endMusicTimer = null;
let transitionTimer = null;
const SCREEN_FADE_MS = 1500;
const SCREEN_BLACK_HOLD_MS = 1000;
let screenFadeEl = null;
let screenFadeCovering = false;
let screenFadeRevealing = false;
let screenFadeTimer = null;
let screenFadeRevealTimer = null;
let screenFadeStartTime = 0;
let screenFadeHoldEnd = 0;
let screenFadeId = 0;
let awardSfxSources = [];
let playMusicEnabled = true;
let dubMusicEnabled = true;
let lastDubMusicSetting = true;
let musicKind = null;
let musicVolume = 1;
let dubMusicVolume = 1;

async function loadMusicCatalog() {
  try {
    const res = await fetch('/api/music');
    musicCatalog = await res.json();
  } catch (e) {
    musicCatalog = null;
  }
}

let musicQueues = {};

// Shuffle-bag per kind, so every track of a kind plays once before any repeats.
function refillMusicQueue(kind) {
  const pool = (musicCatalog?.[kind] || []).slice();
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  // Never open a new cycle with the track that just finished (unless it's the only one).
  const last = musicLastTrack[kind];
  if (pool.length > 1 && pool[0] === last) {
    const swapWith = 1 + Math.floor(Math.random() * (pool.length - 1));
    [pool[0], pool[swapWith]] = [pool[swapWith], pool[0]];
  }
  musicQueues[kind] = pool;
}

function pickMusicTrack(kind) {
  const pool = musicCatalog?.[kind];
  if (!pool || pool.length === 0) return null;
  if (!musicQueues[kind] || musicQueues[kind].length === 0) refillMusicQueue(kind);
  const url = musicQueues[kind].shift();
  if (!url) return null;
  musicLastTrack[kind] = url;
  return url;
}

function clearEndMusicTimer() {
  if (endMusicTimer) { clearTimeout(endMusicTimer); endMusicTimer = null; }
}

function stopCurrentMusic() {
  if (musicFadeTimer) { clearTimeout(musicFadeTimer); musicFadeTimer = null; }
  if (musicSource) {
    try { musicSource.onended = null; } catch (e) {}
    try { musicSource.stop(); } catch (e) {}
    try { musicSource.disconnect(); } catch (e) {}
    musicSource = null;
  }
  if (musicGain) {
    try { musicGain.disconnect(); } catch (e) {}
    musicGain = null;
  }
  musicFading = false;
}

function fadeOutAndStopMusic(ms = 2000) {
  const ctx = sfxAudioCtx;
  if (!musicSource || !musicGain || !ctx || ctx.state === 'closed') {
    stopCurrentMusic();
    return;
  }
  if (ms > 0) {
    const fadeGen = musicGen;
    musicFading = true;
    try {
      musicGain.gain.cancelScheduledValues(ctx.currentTime);
      musicGain.gain.setValueAtTime(musicGain.gain.value, ctx.currentTime);
      musicGain.gain.linearRampToValueAtTime(0, ctx.currentTime + ms / 1000);
    } catch (e) {}
    if (musicFadeTimer) clearTimeout(musicFadeTimer);
    musicFadeTimer = setTimeout(() => {
      musicFadeTimer = null;
      if (musicGen === fadeGen) stopCurrentMusic();
    }, ms + 100);
  } else {
    stopCurrentMusic();
  }
}

async function playHostMusic(kind) {
  if (!musicCatalog || !playMusicEnabled || (kind === 'dub' && !dubMusicEnabled)) {
    // Remember the intended kind so toggling music back on can resume it.
    musicKind = kind;
    return;
  }
  const url = pickMusicTrack(kind);
  if (!url) return;
  const gen = ++musicGen;
  stopCurrentMusic();
  let ctx;
  try {
    ctx = await ensureSfxAudioCtx();
  } catch (e) { return; }
  try {
    const buf = await (await fetch(url)).arrayBuffer();
    if (gen !== musicGen) return;
    const decoded = await ctx.decodeAudioData(buf);
    if (gen !== musicGen) return;
    const source = ctx.createBufferSource();
    source.buffer = decoded;
    // A lone track has nothing to rotate to, so keep looping it seamlessly.
    source.loop = (musicCatalog?.[kind]?.length || 0) <= 1;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    gain.connect(ctx.destination);
    source.connect(gain);
    if (gen !== musicGen) return;
    musicSource = source;
    musicGain = gain;
    musicFading = false;
    musicKind = kind;
    if (!source.loop) {
      // Track ran out — roll a fresh one from the same pool instead of looping.
      source.onended = () => {
        if (gen !== musicGen) return;
        if (musicSource !== source) return;
        if (musicFading) return;
        musicSource = null;
        playHostMusic(kind);
      };
    }
    source.start();
    gain.gain.setTargetAtTime(kind === 'dub' ? dubMusicVolume : musicVolume, ctx.currentTime, 0.15);
  } catch (e) {
    console.warn('[music] play failed for ' + url, e);
  }
}

function readMusicVolume(id) {
  const v = parseFloat(document.getElementById(id)?.value);
  return Number.isFinite(v) ? v : 1;
}

function applyMusicVolumes() {
  musicVolume = readMusicVolume('set-music-volume');
  dubMusicVolume = readMusicVolume('set-dub-music-volume');
  if (musicSource && musicGain && musicKind && sfxAudioCtx && sfxAudioCtx.state !== 'closed') {
    const target = musicKind === 'dub' ? dubMusicVolume : musicVolume;
    try {
      musicGain.gain.cancelScheduledValues(sfxAudioCtx.currentTime);
      musicGain.gain.setTargetAtTime(target, sfxAudioCtx.currentTime, 0.15);
    } catch (e) {}
  }
}

function stopAwardSfxSources() {
  for (const s of awardSfxSources) {
    try { s.stop(); } catch (e) {}
    try { s.disconnect(); } catch (e) {}
  }
  awardSfxSources = [];
}

function shutdownAllAudio(opts = {}) {
  if (transitionTimer) { clearTimeout(transitionTimer); transitionTimer = null; }
  clearEndMusicTimer();
  stopWinnerSong();
  stopAwardSfxSources();
  stopHostVideoPlayback();
  if (!opts.keepMusic) stopCurrentMusic();
}

function getScreenFadeEl() {
  if (!screenFadeEl) screenFadeEl = document.getElementById('screen-fade');
  return screenFadeEl;
}

function blackoutStart(ms) {
  const el = getScreenFadeEl();
  if (!el) return;
  clearTimeout(screenFadeTimer);
  screenFadeTimer = null;
  clearTimeout(screenFadeRevealTimer);
  screenFadeRevealTimer = null;
  el.style.transitionDuration = ms + 'ms';
  el.classList.add('active');
  screenFadeCovering = true;
  screenFadeRevealing = false;
  screenFadeStartTime = Date.now();
}

function blackoutEnd(ms) {
  const el = getScreenFadeEl();
  if (!el) return;
  el.style.transitionDuration = ms + 'ms';
  el.classList.remove('active');
  screenFadeCovering = false;
  screenFadeRevealing = true;
  screenFadeStartTime = Date.now();
  clearTimeout(screenFadeRevealTimer);
  screenFadeRevealTimer = setTimeout(() => {
    screenFadeRevealTimer = null;
    screenFadeRevealing = false;
  }, ms + 100);
}

function transitionTo(action, opts = {}) {
  const el = getScreenFadeEl();
  if (!el) { action(); return; }
  const inMs = opts.inMs ?? SCREEN_FADE_MS;
  const holdMs = opts.holdMs ?? SCREEN_BLACK_HOLD_MS;
  const outMs = opts.outMs ?? SCREEN_FADE_MS;
  const audioFade = opts.audioFade !== false;
  const id = ++screenFadeId;

  if (screenFadeCovering || screenFadeRevealing) {
    // A fade is already in flight — apply this change under the current black
    // and let the in-flight cycle reveal it (prevents double-fade).
    clearTimeout(screenFadeTimer);
    screenFadeTimer = null;
    const remain = Math.max(0, screenFadeHoldEnd - Date.now());
    screenFadeTimer = setTimeout(() => {
      screenFadeTimer = null;
      if (id !== screenFadeId) return;
      if (opts.backstop) { try { opts.backstop(); } catch (e) { console.error('[transition] backstop failed', e); } }
      try { action(); } catch (e) { console.error('[transition] phase action failed', e); }
      blackoutEnd(outMs);
    }, remain);
    return;
  }

  blackoutStart(inMs);
  screenFadeHoldEnd = Date.now() + inMs + holdMs;
  if (audioFade) fadeOutAndStopMusic(inMs);
  screenFadeTimer = setTimeout(() => {
    screenFadeTimer = null;
    if (id !== screenFadeId) return;
    if (opts.backstop) { try { opts.backstop(); } catch (e) { console.error('[transition] backstop failed', e); } }
    try { action(); } catch (e) { console.error('[transition] phase action failed', e); }
    blackoutEnd(outMs);
  }, inMs + holdMs);
}

function fadeAndThen(action, delayMs = SCREEN_FADE_MS) {
  transitionTo(action, {
    inMs: delayMs,
    holdMs: SCREEN_BLACK_HOLD_MS,
    outMs: delayMs,
    backstop: shutdownAllAudio,
  });
}

async function playWinnerSong(url) {
  clearEndMusicTimer();
  if (!url) {
    endMusicTimer = setTimeout(() => playHostMusic('end'), 1000);
    return;
  }
  let ctx;
  try {
    ctx = await ensureSfxAudioCtx();
  } catch (e) {
    endMusicTimer = setTimeout(() => playHostMusic('end'), 1000);
    return;
  }
  fetch(url)
    .then(r => r.arrayBuffer())
    .then(buf => ctx.decodeAudioData(buf))
    .then(decoded => {
      const buffer = truncateAudioBuffer(ctx, decoded, 600);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start();
      winnerSongSource = source;
      source.onended = () => { if (winnerSongSource === source) winnerSongSource = null; };
      endMusicTimer = setTimeout(() => playHostMusic('end'), (buffer.duration + 1) * 1000);
    })
    .catch((e) => {
      console.warn('[winner-song] failed to play ' + url, e);
      endMusicTimer = setTimeout(() => playHostMusic('end'), 1000);
    });
}

function stopWinnerSong() {
  clearEndMusicTimer();
  if (winnerSongSource) {
    try { winnerSongSource.stop(); } catch (e) {}
    winnerSongSource = null;
  }
}

function clearAwardsTimeout() {
  if (awardsTimeout) {
    clearTimeout(awardsTimeout);
    awardsTimeout = null;
  }
  if (currentParticles) {
    currentParticles.forEach(p => p.remove());
    currentParticles = [];
  }
}

function createAwardParticles(emoji, count) {
  const particles = [];
  for (let i = 0; i < count; i++) {
    const el = document.createElement('span');
    el.className = 'award-emoji-particle';
    el.innerHTML = emojiToImgStr(emoji);
    el.style.left = (Math.random() * 100).toFixed(1) + '%';
    el.style.top = (Math.random() * 100).toFixed(1) + '%';
    el.style.setProperty('--delay', (Math.random() * 3).toFixed(1) + 's');
    el.style.setProperty('--duration', (1.5 + Math.random() * 2).toFixed(1) + 's');
    el.style.setProperty('--size', (0.5 + Math.random() * 1.5).toFixed(1));
    el.style.fontSize = (1 + Math.random() * 2.5).toFixed(1) + 'rem';
    particles.push(el);
  }
  return particles;
}

let currentParticles = [];

function showAwardsOnHost(awards, soundEffects) {
  const container = document.getElementById('awards-container-host');
  container.innerHTML = '';

  if (awards.length === 0) {
    socket.emit('end-awards', { roomCode });
    return;
  }

  for (const award of awards) {
    const card = document.createElement('div');
    card.className = 'award-card';
    card.dataset.emoji = award.emoji;
    card.dataset.type = award.type;
    card.innerHTML = emojiToImg(`
      <div class="award-emoji">${award.emoji}</div>
      <div class="award-title">${esc(award.title)}</div>
      <div class="award-winners">${award.winners.map(w => esc(w.name)).join(', ')}</div>
    `);
    container.appendChild(card);
  }

  const cards = container.querySelectorAll('.award-card');
  let idx = 0;

  function clearParticles() {
    currentParticles.forEach(p => p.remove());
    currentParticles = [];
  }

  function showNext() {
    clearParticles();
    if (idx > 0) {
      cards[idx - 1].classList.remove('award-visible');
    }
    if (idx < cards.length) {
      const card = cards[idx];
      card.classList.add('award-visible');
      playAwardSound(card.dataset.type, soundEffects);
      currentParticles = createAwardParticles(card.dataset.emoji, 20);
      currentParticles.forEach(p => document.body.appendChild(p));
      idx++;
      awardsTimeout = setTimeout(showNext, 3000);
    } else {
      awardsTimeout = setTimeout(() => {
        clearParticles();
        socket.emit('end-awards', { roomCode });
      }, 500);
    }
  }

  showNext();
}

function startAwardsCountdown() {
  const countdownEl = document.getElementById('next-round-countdown');
  const pauseBtn = document.getElementById('pause-countdown-btn');
  const connectedPlayers = gameStateCache.players?.filter(p => p.connected).length || 0;
  const baseSeconds = 10 + Math.max(0, connectedPlayers - 6);
  finalScoreboardPaused = false;
  finalScoreboardRemaining = baseSeconds;
  countdownEl.textContent = `Awards in ${finalScoreboardRemaining}...`;
  countdownEl.style.display = '';
  pauseBtn.style.display = 'inline-block';
  pauseBtn.innerHTML = emojiToImg('⏸');

  if (finalScoreboardCountdown) clearInterval(finalScoreboardCountdown);
  finalScoreboardCountdown = setInterval(() => {
    if (finalScoreboardPaused) return;
    finalScoreboardRemaining--;
    countdownEl.textContent = `Awards in ${finalScoreboardRemaining}...`;
    if (finalScoreboardRemaining <= 0) {
      clearInterval(finalScoreboardCountdown);
      finalScoreboardCountdown = null;
      countdownEl.style.display = 'none';
      pauseBtn.style.display = 'none';
      document.getElementById('next-round-btn').click();
    }
  }, 1000);
}

/* ── Game Over ────────────────────────────────────── */

function showGameOverOnHost(gameState, votingSkipped) {
  const board = document.getElementById('final-scoreboard-host');
  const winnerTextEl = document.getElementById('winner-text-host');
  const winnerEmojiEl = document.getElementById('winner-emoji-anim');

  // Reset winner reveal state
  winnerTextEl.textContent = '';
  winnerEmojiEl.textContent = '';
  winnerEmojiEl.className = 'winner-emoji-container';

  if (votingSkipped) {
    winnerTextEl.innerHTML = 'Thanks for playing!';
    board.innerHTML = '<p class="voting-skipped-msg">No voting this game — there are no winners or losers!</p>';
    document.getElementById('new-game-btn').style.display = 'inline-block';
    document.getElementById('pause-game-btn').style.display = 'none';
    return;
  }

  const validPlayers = gameState.players.filter(p => p.connected);
  const sorted = [...validPlayers].sort((a, b) => b.score - a.score);
  const topScore = sorted[0]?.score ?? 0;
  const tied = sorted.filter(p => p.score === topScore);

  let rank = 1;
  board.innerHTML = sorted.map((p, i) => {
    if (i > 0 && p.score < sorted[i - 1].score) rank = i + 1;
    const totals = gameState.playerEmojiTotals?.[p.id];
    const emojis = totals ? renderEmojiTotals(totals) : '';
    return `
      <div class="score-row${p.score === topScore ? ' first-place' : ''}">
        <span class="rank">#${rank}</span>
        <span class="name">${esc(p.name)}</span>
        <span class="score" data-from="0" data-target="${p.score}">${p.score}</span>
        ${emojis ? `<span class="score-emojis">${emojis}</span>` : ''}
      </div>
    `;
  }).join('');

  animateScoreboard(board, sorted.length, () => {
    if (tied.length > 1) {
      winnerTextEl.innerHTML = emojiToImg(`🏆 It's a tie! ${tied.map(p => esc(p.name)).join(', ')}`);
      explodeEmojiTotals(tied.map(p => p.id), gameState);
    } else {
      winnerTextEl.innerHTML = emojiToImg(`🏆 ${esc(tied[0]?.name || 'Nobody')} Wins!`);
      const emoji = tied[0]?.emoji;
      if (emoji) {
        winnerEmojiEl.innerHTML = emojiToImgStr(emoji);
        winnerEmojiEl.classList.add('animating');
        winnerEmojiEl.addEventListener('animationend', function handler() {
          this.removeEventListener('animationend', handler);
          this.classList.remove('animating');
          this.classList.add('pulsing');
        }, { once: true });
      }
      explodeEmojiTotals([tied[0].id], gameState);
    }
  });

  document.getElementById('pause-game-btn').style.display = 'none';
  document.getElementById('new-game-btn').style.display = 'inline-block';
}

document.getElementById('back-to-lobby-btn').addEventListener('click', () => {
  fadeAndThen(() => socket.emit('back-to-lobby', { roomCode }));
});

document.getElementById('kicked-toggle').addEventListener('click', () => {
  const list = document.getElementById('kicked-list');
  list.style.display = list.style.display === 'none' ? 'flex' : 'none';
});

/* ── Utilities ────────────────────────────────────── */

function esc(t) {
  const d = document.createElement('div');
  d.textContent = t;
  return d.innerHTML;
}

/* ── Host Playback (Same Video Mode) ───────────────── */

function setupHostAudioContext() {
  try {
    PlaybackEngine.ensureAudioGraph(hostVideo, {
      volumeId: 'host-playback-volume',
      boostId: 'host-game-boost',
    });
    return true;
  } catch (e) {
    console.warn('Host Web Audio API failed, falling back to video.muted:', e);
    return false;
  }
}

function scheduleHostPlaybackTransitions() {
  if (!hostVideo) return;
  PlaybackEngine.scheduleDubMuting(hostVideo, hostDubTimings);
}

// 3-2-1 countdown between automatic host-side replays, mirroring the
// playback phase's between-clips countdown so the restart isn't a hard cut.
function startHostReplayCountdown() {
  const video = hostVideo;
  if (!video) return;

  cancelHostReplayCountdown();
  video.pause();
  video.currentTime = 0;
  video.classList.add('loading');

  const countdownEl = document.getElementById('host-playback-countdown');
  const countdownNumber = document.getElementById('host-playback-countdown-number');
  if (!countdownEl || !countdownNumber) {
    // Overlay missing — fall back to the old instant replay rather than stall.
    video.classList.remove('loading');
    video.play();
    scheduleHostPlaybackTransitions();
    hostPlaybackRafLoop = hostMonitorPlaybackPosition();
    if (hostPlaybackRafLoop) hostPlaybackRafLoop();
    return;
  }

  countdownEl.style.display = 'flex';
  countdownNumber.textContent = '3';
  let count = 3;
  hostReplayCountdownTimer = setInterval(() => {
    count--;
    if (count > 0) {
      countdownNumber.textContent = count;
      return;
    }
    clearInterval(hostReplayCountdownTimer);
    hostReplayCountdownTimer = null;
    countdownEl.style.display = 'none';
    video.classList.remove('loading');
    if (!hostVideo) return;
    hostVideo.play();
    scheduleHostPlaybackTransitions();
    const pauseBtn = document.getElementById('host-playback-pause-btn');
    if (pauseBtn) pauseBtn.innerHTML = emojiToImg('⏸ Pause');
    hostPlaybackRafLoop = hostMonitorPlaybackPosition();
    if (hostPlaybackRafLoop) hostPlaybackRafLoop();
  }, 1000);
}

function hostMonitorPlaybackPosition() {
  if (!hostVideo) return null;
  const subtitlesEl = document.getElementById('host-playback-subtitles');

  function check() {
    if (hostVideo.ended) {
      hostVideoPlayCount++;
      
      if (hostVideoPlayCount < hostVideoReplayCount) {
        // Auto-replay after the same 3s countdown the playback phase uses
        startHostReplayCountdown();
      } else {
        // All replays done, show "Start Dub Phase" button and auto-advance after 3s
        document.getElementById('host-start-dub-btn').style.display = 'inline-block';
        document.getElementById('host-playback-replay-btn').style.display = 'inline-block';
        if (hostAutoStartTimeout) clearTimeout(hostAutoStartTimeout);
        hostAutoStartTimeout = setTimeout(() => {
          if (!roomCode) return;
          stopHostVideoPlayback();
          document.getElementById('host-start-dub-btn').style.display = 'none';
          socket.emit('start-dub-phase', { roomCode });
        }, 3000);
      }
      return;
    }

    // Drift correction
    PlaybackEngine.checkDrift(hostVideo, hostDubTimings, scheduleHostPlaybackTransitions);

    // Update subtitles
    PlaybackEngine.renderSubtitleOverlay(subtitlesEl, hostSubtitleSegments, hostVideo.currentTime * 1000);

    // Update progress bar
    updateHostPlaybackProgress();

    hostPlaybackRafId = requestAnimationFrame(check);
  }
  return check;
}

function updateHostPlaybackProgress() {
  const progressInput = document.getElementById('host-playback-progress');
  if (!hostVideo || hostVideo.duration === 0) return;
  
  const pct = (hostVideo.currentTime / hostVideo.duration) * 100;
  if (progressInput) progressInput.value = pct;
}

function showHostPlaybackControls() {
  const bar = document.getElementById('host-playback-controls');
  const progress = document.getElementById('host-playback-progress');
  if (bar) bar.classList.remove('playback-controls-hidden');
  if (progress) progress.classList.remove('playback-controls-hidden');
  clearTimeout(hostPlaybackControlsTimeout);
  hostPlaybackControlsTimeout = setTimeout(hideHostPlaybackControls, 3000);
}

function hideHostPlaybackControls() {
  const bar = document.getElementById('host-playback-controls');
  const progress = document.getElementById('host-playback-progress');
  if (bar) bar.classList.add('playback-controls-hidden');
  if (progress) progress.classList.add('playback-controls-hidden');
}

// Host playback control handlers
function initHostPlaybackControls() {
  if (hostPlaybackControlsInitialized) return;
  hostPlaybackControlsInitialized = true;

  const video = document.getElementById('host-video');
  const pauseBtn = document.getElementById('host-playback-pause-btn');
  const replayBtn = document.getElementById('host-playback-replay-btn');
  const progressInput = document.getElementById('host-playback-progress');
  const volumeInput = document.getElementById('host-playback-volume');
  const boostCheckbox = document.getElementById('host-game-boost');
  const startDubBtn = document.getElementById('host-start-dub-btn');

  // Pause/Resume
  pauseBtn?.addEventListener('click', () => {
    // Clicking during the between-play countdown skips the wait and starts now.
    cancelHostReplayCountdown();
    if (video.paused || video.ended) {
      if (video.ended) video.currentTime = 0;
      video.play();
      scheduleHostPlaybackTransitions();
      cancelAnimationFrame(hostPlaybackRafId);
      hostPlaybackRafId = null;
      hostPlaybackRafLoop = hostMonitorPlaybackPosition();
      hostPlaybackRafLoop();
      pauseBtn.innerHTML = emojiToImg('⏸ Pause');
    } else {
      video.pause();
      cancelAnimationFrame(hostPlaybackRafId);
      hostPlaybackRafId = null;
      pauseBtn.innerHTML = emojiToImg('▶ Resume');
    }
  });

  // Skip — stop playback and start dub phase immediately
  document.getElementById('host-playback-skip-btn')?.addEventListener('click', () => {
    if (hostAutoStartTimeout) { clearTimeout(hostAutoStartTimeout); hostAutoStartTimeout = null; }
    document.getElementById('host-start-dub-btn').style.display = 'none';
    stopHostVideoPlayback();
    if (!roomCode) return;
    socket.emit('start-dub-phase', { roomCode });
  });

  // Replay
  replayBtn?.addEventListener('click', () => {
    cancelHostReplayCountdown();
    video.currentTime = 0;
    video.play();
    scheduleHostPlaybackTransitions();
    hostVideoPlayCount++;
    pauseBtn.innerHTML = emojiToImg('⏸ Pause');
    if (hostPlaybackRafId) { cancelAnimationFrame(hostPlaybackRafId); hostPlaybackRafId = null; }
    hostPlaybackRafLoop = hostMonitorPlaybackPosition();
    hostPlaybackRafLoop();
    showHostPlaybackControls();
  });

  // Progress bar seek
  progressInput?.addEventListener('input', () => {
    cancelHostReplayCountdown();
    if (video.duration) {
      video.currentTime = (progressInput.value / 100) * video.duration;
      scheduleHostPlaybackTransitions();
      showHostPlaybackControls();
    }
  });

  // Volume
  volumeInput?.addEventListener('input', () => {
    const playbackSlider = document.getElementById('playback-volume');
    if (playbackSlider) playbackSlider.value = volumeInput.value;
    if (hostVideo) {
      PlaybackEngine.setVolume(hostVideo, parseFloat(volumeInput.value));
      scheduleHostPlaybackTransitions();
    }
  });

  boostCheckbox?.addEventListener('change', () => {
    const playbackBoost = document.getElementById('game-boost');
    if (playbackBoost) playbackBoost.checked = boostCheckbox.checked;
    PlaybackEngine.setBoostEnabled(boostCheckbox.checked);
  });

  // Mouse movement shows controls
  document.getElementById('host-playback-section')?.addEventListener('mousemove', showHostPlaybackControls);
  document.getElementById('host-playback-section')?.addEventListener('mouseleave', hideHostPlaybackControls);

  // Start Dub Phase button
  startDubBtn?.addEventListener('click', () => {
    if (!roomCode) return;
    stopHostVideoPlayback();
    socket.emit('start-dub-phase', { roomCode });
  });

  // Video ended handler (for auto-replay)
  video.addEventListener('ended', () => {
    // Handled in hostMonitorPlaybackPosition
  });

  // Canplaythrough for initial play
  video.addEventListener('canplaythrough', () => {
    showHostPlaybackControls();
  }, { once: true });
}

/* ── Export Submission ─────────────────────────── */

function exportSubmission(item, exportBtn) {
  const btn = exportBtn || document.getElementById('playback-export-btn');
  if (!btn) return;
  const origText = btn.textContent;
  if (!exportBtn) {
    btn.innerHTML = emojiToImg('⏳ Saving...');
    btn.disabled = true;
  }

  const recordingFilename = item.recordingPath.split('/').pop();
  const body = {
    clipId: item.clipId,
    recordingFilename,
    dubTimings: item.dubTimings,
    playerName: item.playerName,
  };

  const v = item._savedVolumes || {};
  const volume = v.playbackVolume ?? parseFloat(document.getElementById('playback-volume')?.value || 1);
  body.playbackVolume = volume;
  body.recordingVolume = volume;
  body.applyGameBoost = v.gameBoost ?? document.getElementById('game-boost')?.checked ?? false;

  fetch('/api/export-submission', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
    .then(r => r.json())
    .then(data => {
      if (data.error) throw new Error(data.error);
      btn.innerHTML = emojiToImg('✅ Saved');
      btn.disabled = false;
      setTimeout(() => { btn.innerHTML = emojiToImg('💾 Save'); btn.disabled = false; }, 3000);
    })
    .catch(err => {
      console.error('[export]', err);
      btn.innerHTML = emojiToImg('❌ Failed');
      btn.disabled = false;
      setTimeout(() => { btn.textContent = origText; btn.disabled = false; }, 3000);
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

loadSettings();
loadMusicCatalog();
loadAvailableModels();
connect();
