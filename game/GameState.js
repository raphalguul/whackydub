const crypto = require('crypto');
const config = require('../config');

const STATES = Object.freeze({
  LOBBY: 'lobby',
  DUB: 'dub',
  PLAYBACK: 'playback',
  VOTING: 'voting',
  RESULTS: 'results',
  AWARDS: 'awards',
  GAME_OVER: 'gameOver',
});

const BONUS_TYPES = Object.freeze(['wtf', 'eww', 'love']);

// Settings the host may change once a game is running. Every one of these is read
// per-event (per vote, per recording submission) rather than baked in when the game
// starts, so the new value takes effect immediately. Everything else is structural or
// destructive mid-game and stays lobby-only:
//   rounds/sameVideoMode/videoReplayCount/dubMinMs/preferredLengthMs — read at game start
//   recordTimer/voteTimer                    — latched when each phase begins
//   audioNormalizeEnabled/audioTargetLufs    — recordings are normalized per submission
//                                              in place (source overwritten), so a mid-game
//                                              flip would mix loudness inside one round
const LIVE_SAFE_SETTINGS = new Set([
  'liveTally',
  'transcribeEnabled',
  'transcribeModel',
  'transcribeUseCuda',
  'audienceSfxEnabled',
  'waitForAudienceVotes',
]);

const EMOJI_POOL = ['🥴','🤪','🤡','🧐','🤠','🙃','😇','🤑','🤥','😴','🤒','😵','🤓','🥶','🥳','👶','👵','🤴','🤰','🫃','💃','🧕','👨‍🍳','👮','💂','👩‍🎨','👩‍🦽','🧛','🧌','👽','🤖','👻','🎃','👾','😈','💩','💌','🖕','🖖🏿','🤘','🫦','🧠','🐶','🐱','🐭','🐹','🐰','🦊','🐻','🐼','🐨','🐘', '🐵', '🦙', '🐤','🐧','🦆','🦉','🦇','🐺','🐗','🦄','🐝','🦋','🐌','🔥','🌈','💎','🎯','🎮','🎲','🎨','🎤','🎧','🎸','🎺','⚡','🕹️','💦'];
const SECRET_EMOJI = '😎';
const KIMBO_EMOJI = '🍑';
const DIB_EMOJI = '🦖';
const AGWITCH_EMOJI = '🐀';
const FROG_EMOJI = '🐸';
const FATPUSSY_EMOJI = '🍑';
const DUKE_EMOJI = '💀';

const BUILTIN_SECRET_EMOJIS = {
  boi: SECRET_EMOJI,
  kimbo: KIMBO_EMOJI,
  pussy: KIMBO_EMOJI,
  dib: DIB_EMOJI,
  agwitch: AGWITCH_EMOJI,
  frog: FROG_EMOJI,
  fatpussy: FATPUSSY_EMOJI,
  duke: DUKE_EMOJI,
};

const BUILTIN_SECRET_NAMES = {
  boi: ['boi'],
  kimbo: ['kimbo', 'pussy'],
  pussy: ['kimbo', 'pussy'],
  dib: ['dib'],
  agwitch: ['agwitch'],
  frog: ['frog'],
  fatpussy: ['fatpussy'],
  duke: ['duke'],
};

// unicode secret emoji -> the name fragments that unlock it (derived, so the
// builtin unicode rules can never drift from the file-based ones above)
const EMOJI_SECRET_NAMES = {};
for (const [key, unicode] of Object.entries(BUILTIN_SECRET_EMOJIS)) {
  EMOJI_SECRET_NAMES[unicode] = Array.from(new Set([...(EMOJI_SECRET_NAMES[unicode] || []), ...BUILTIN_SECRET_NAMES[key]]));
}

// A trailing `_<digits>` in a SECRET_<key> filename is a serial number, so
// SECRET_boi_2.png is another option for the SAME audience as SECRET_boi.png.
// Returns null when there is nothing to strip.
function stripSecretSerial(secretKey) {
  const base = String(secretKey).replace(/(?:_\d+)+$/, '');
  return base && base !== secretKey ? base : null;
}

// Every name fragment a SECRET_<key> entry matches on: the literal key plus its
// serial-stripped base, each also in underscore-free form because player names
// are restricted to letters/digits/spaces (so `very_vip` must match "very vip").
function customSecretNames(secretKey) {
  const key = String(secretKey || '').toLowerCase();
  if (!key) return [];
  const variants = [key, stripSecretSerial(key)].filter(Boolean);
  return Array.from(new Set(variants.flatMap(v => [v, v.replace(/_/g, ' ')])));
}

function nameMatchesAny(name, names) {
  const n = String(name == null ? '' : name).toLowerCase();
  return names.some(fragment => n.includes(fragment));
}

// Cumulative by design: a custom secret (boi.png, SECRET_boi_2.png, …) ADDS an
// option for its audience, it never removes the builtin unicode secret.
function isEmojiEligible(name, emoji, customEmojiMap = {}) {
  // Builtin special emojis (😎🍑🦖…) share their file-based twin's fragments
  const builtinNames = EMOJI_SECRET_NAMES[String(emoji)];
  if (builtinNames) return nameMatchesAny(name, builtinNames);

  // Custom emoji (map keys are lowercased filename stems)
  const custom = customEmojiMap[String(emoji).toLowerCase()];
  if (custom?.secretNames?.length) return nameMatchesAny(name, custom.secretNames);
  if (custom?.type === 'builtin-secret') return nameMatchesAny(name, BUILTIN_SECRET_NAMES[custom.builtinKey] || []);
  if (custom?.type === 'custom-secret') return nameMatchesAny(name, customSecretNames(custom.secretKey));
  return true;
}

// What scanCustomEmojis (server.js) spreads into a map entry for one file stem.
// Builtin names (boi/kimbo/…) keep their historical table semantics; a stem
// beginning SECRET_ becomes a custom secret; everything else is regular.
function buildEmojiSecretInfo(stem) {
  const key = String(stem).toLowerCase();
  if (BUILTIN_SECRET_EMOJIS[key]) {
    return { type: 'builtin-secret', builtinKey: key, secretNames: [...BUILTIN_SECRET_NAMES[key]] };
  }
  if (/^secret_/.test(key)) {
    const secretKey = key.slice(7);
    if (secretKey) {
      return { type: 'custom-secret', secretKey, secretNames: customSecretNames(secretKey) };
    }
  }
  return { type: 'regular' };
}

class GameState {
  constructor(roomCode, settings = {}, customEmojiMap = {}) {
    this.roomCode = roomCode;
    this.state = STATES.LOBBY;
    this.players = [];
    this.audience = [];
    this.hostId = null;
    // Pause is a per-phase concept, written/cleared by the pause-game and
    // resume-game handlers in server.js. Declared here so resetForLobby() can
    // reliably clear it — a pause that survives a reset makes every transition
    // guard in server.js refuse to advance the next game.
    this._paused = false;
    this.settings = {
      rounds: config.DEFAULT_ROUNDS,
      recordTimer: config.DEFAULT_RECORD_TIMER,
      voteTimer: config.DEFAULT_VOTE_TIMER,
      dubMinMs: config.DUB_MIN_DURATION_MS,
      liveTally: false,
      bestVotePoints: config.BEST_VOTE_POINTS,
      bonusVotePoints: config.BONUS_VOTE_POINTS,
      transcribeEnabled: true,
      transcribeModel: 'large',
      transcribeUseCuda: false,
      sameVideoMode: config.DEFAULT_SAME_VIDEO_MODE,
      videoReplayCount: config.DEFAULT_VIDEO_REPLAY_COUNT,
      waitForAudienceVotes: false,
      audienceSfxEnabled: true,
      avoidClipRepetition: true,
      ...settings,
    };
    this.currentRound = 0;
    this.totalRounds = this.settings.rounds;
    this.rounds = [];
    this.usedClipIds = new Set();
    this.createdAt = Date.now();
    this._pauseRequestDenied = new Set();
    this._kickedPlayers = [];
    this.playerEmojiTotals = {};

    // Custom emojis
    this.customEmojiMap = customEmojiMap;
    this.customEmojiPool = Object.entries(this.customEmojiMap).map(([name, info]) => ({
      name,
      url: info.url,
      isSecret: info.type === 'builtin-secret' || info.type === 'custom-secret',
      secretKey: info.secretKey || info.builtinKey,
      builtinEmoji: info.builtinKey ? BUILTIN_SECRET_EMOJIS[info.builtinKey] : null,
    }));

    // Available emojis include standard pool + builtin secrets + custom emoji names
    const standardEmojis = [...EMOJI_POOL, SECRET_EMOJI, KIMBO_EMOJI, DIB_EMOJI, AGWITCH_EMOJI, FROG_EMOJI, DUKE_EMOJI];
    const customEmojiNames = this.customEmojiPool.map(e => e.name);
    this.availableEmojis = new Set([...customEmojiNames, ...standardEmojis]);
    this.votingEverEnabled = false;
  }

  addPlayer(id, name, preferredEmoji = '') {
    if (this.players.length >= config.MAX_PLAYERS) return null;
    if (this.players.some(p => p.id === id)) return null;

    let emoji = '';
    if (preferredEmoji && this.availableEmojis.has(preferredEmoji) && isEmojiEligible(name, preferredEmoji, this.customEmojiMap)) {
      emoji = preferredEmoji;
      this.availableEmojis.delete(preferredEmoji);
    } else {
      // Auto-assign secret emoji if eligible and available
      for (const secret of [SECRET_EMOJI, KIMBO_EMOJI, DIB_EMOJI, AGWITCH_EMOJI, FROG_EMOJI, DUKE_EMOJI]) {
        if (this.availableEmojis.has(secret) && isEmojiEligible(name, secret, this.customEmojiMap)) {
          emoji = secret;
          this.availableEmojis.delete(secret);
          break;
        }
      }
      if (!emoji) {
        const eligible = Array.from(this.availableEmojis).filter(e => isEmojiEligible(name, e, this.customEmojiMap));
        if (eligible.length > 0) {
          emoji = eligible[Math.floor(Math.random() * eligible.length)];
          this.availableEmojis.delete(emoji);
        }
      }
    }

    const player = { id, name, emoji, connected: true, score: 0, joinedAt: Date.now(), playerUuid: crypto.randomUUID() };
    this.players.push(player);
    return player;
  }

  addAudienceMember(id, name, preferredEmoji = '') {
    if ((this.audience.length + this.players.length) >= config.MAX_PLAYERS + config.MAX_AUDIENCE) return null;
    if (this.audience.some(a => a.id === id)) return null;

    let emoji = '';
    if (preferredEmoji && this.availableEmojis.has(preferredEmoji) && isEmojiEligible(name, preferredEmoji, this.customEmojiMap)) {
      emoji = preferredEmoji;
      this.availableEmojis.delete(preferredEmoji);
    } else {
      const eligible = Array.from(this.availableEmojis).filter(e => isEmojiEligible(name, e, this.customEmojiMap));
      if (eligible.length > 0) {
        emoji = eligible[Math.floor(Math.random() * eligible.length)];
        this.availableEmojis.delete(emoji);
      }
    }

    const member = { id, name, emoji, connected: true, joinedAt: Date.now(), playerUuid: crypto.randomUUID() };
    this.audience.push(member);
    return member;
  }

  removeAudienceMember(id) {
    const idx = this.audience.findIndex(a => a.id === id);
    if (idx === -1) return false;
    const member = this.audience[idx];
    if (member.emoji) this.availableEmojis.add(member.emoji);
    this.audience.splice(idx, 1);
    return true;
  }

  setAudienceConnected(id, connected) {
    const member = this.audience.find(a => a.id === id);
    if (member) member.connected = connected;
  }

  // Move an audience membership onto a new socket id, carrying its pending vote
  // with it. Without this the vote is stranded under the dead id and the
  // reconnected member voting again double-counts them in the same round.
  reconnectAudienceMember(oldId, newId) {
    const member = this.audience.find(a => a.id === oldId);
    if (!member) return null;
    member.id = newId;
    member.connected = true;
    for (const round of this.rounds) {
      for (const v of round.votes) {
        if (v.voterId === oldId) v.voterId = newId;
      }
      if (round.voteSubmitted.delete(oldId)) round.voteSubmitted.add(newId);
    }
    return member;
  }

  // A disconnected membership whose name would otherwise block a fresh join
  // can be re-claimed ONLY by presenting its playerUuid — a value no other
  // client ever receives (players' uuids are not in toPublic, and after the
  // audience broadcast trim neither are theirs). Name alone is never enough,
  // so a stranger who knows the name cannot hijack the seat during the grace
  // window; the real owner can, even with their reconnect token lost.
  findAdoptableMember(name, playerUuid, { audience = false } = {}) {
    if (!playerUuid) return null;
    const list = audience ? this.audience : this.players;
    const trimmed = String(name || '').trim().toLowerCase();
    const owner = list.find(m => m.name.toLowerCase() === trimmed);
    if (!owner || owner.connected) return null;
    if (owner.playerUuid !== playerUuid) return null;
    if (this._kickedPlayers.some(k => k.playerUuid === playerUuid)) return null;
    return owner;
  }

  removePlayer(playerId) {
    const idx = this.players.findIndex(p => p.id === playerId);
    if (idx === -1) return false;
    const player = this.players[idx];
    if (player.emoji) this.availableEmojis.add(player.emoji);
    this.players.splice(idx, 1);
    return true;
  }

  kickPlayer(playerId) {
    return this.removePlayer(playerId);
  }

  kickDuringGame(playerId) {
    const player = this.players.find(p => p.id === playerId);
    if (!player) return false;

    // Skip recording in current round (handles DUB phase)
    this.skipRecording(playerId);

    // Mark the kicked player's assignment in all rounds as skipped so their
    // clip never plays in later rounds (they cannot rejoin this game)
    for (const r of this.rounds) {
      const assignment = r.assignments.find(a => a.playerId === playerId);
      if (assignment) {
        assignment.skipped = true;
        assignment.submitted = true;
      }
    }

    // Remove any existing votes from current round (handles VOTING phase)
    const round = this.currentRoundData;
    if (round) {
      round.votes = round.votes.filter(v => v.voterId !== playerId);
      round.voteSubmitted.delete(playerId);
      // Mark assignment as skipped so it won't appear in voting
      const assignment = round.assignments.find(a => a.playerId === playerId);
      if (assignment) assignment.skipped = true;
    }

    // Remove votes targeting this player across all rounds
    for (const r of this.rounds) {
      r.votes = r.votes.filter(v => v.bestPlayerId !== playerId && v.bonusPlayerId !== playerId);
    }

    // Remove accumulated emoji totals for kicked player
    delete this.playerEmojiTotals[playerId];

    // Add to kicked players list (permanent ban from this game)
    this.addKickedPlayer(player.playerUuid, player.name);

    // Release emoji and remove player from the game
    if (player.emoji) this.availableEmojis.add(player.emoji);
    this.players = this.players.filter(p => p.id !== playerId);

    return true;
  }

  addKickedPlayer(playerUuid, name) {
    if (!this._kickedPlayers.some(k => k.playerUuid === playerUuid)) {
      this._kickedPlayers.push({ playerUuid, name });
    }
  }

  removeKickedPlayer(playerUuid) {
    this._kickedPlayers = this._kickedPlayers.filter(k => k.playerUuid !== playerUuid);
  }

  reconnectPlayer(oldId, newId) {
    const player = this.players.find(p => p.id === oldId);
    if (!player) return false;
    player.id = newId;
    player.connected = true;
    // Update round assignments that reference the old ID
    for (const round of this.rounds) {
      for (const a of round.assignments) {
        if (a.playerId === oldId) a.playerId = newId;
      }
      // Update playbackOrder with the new ID
      for (let i = 0; i < round.playbackOrder.length; i++) {
        if (round.playbackOrder[i] === oldId) round.playbackOrder[i] = newId;
      }
      // Transfer votes from old ID to new ID
      for (const v of round.votes) {
        if (v.voterId === oldId) v.voterId = newId;
        if (v.bestPlayerId === oldId) v.bestPlayerId = newId;
        if (v.bonusPlayerId === oldId) v.bonusPlayerId = newId;
      }
      if (round.voteSubmitted.has(oldId)) {
        round.voteSubmitted.delete(oldId);
        round.voteSubmitted.add(newId);
      }
    }
    if (this.playerEmojiTotals[oldId]) {
      this.playerEmojiTotals[newId] = this.playerEmojiTotals[oldId];
      delete this.playerEmojiTotals[oldId];
    }
    return true;
  }

  setConnected(playerId, connected) {
    const player = this.players.find(p => p.id === playerId);
    if (player) player.connected = connected;
  }

  claimEmoji(playerId, newEmoji) {
    const player = this.players.find(p => p.id === playerId) || this.audience.find(a => a.id === playerId);
    if (!player || this.state !== STATES.LOBBY) return false;
    if (/agwitch/i.test(player.name) && player.emoji === AGWITCH_EMOJI) {
      const anotherAgwitchHasIt = this.players.some(p => p !== player && p.emoji === AGWITCH_EMOJI && /agwitch/i.test(p.name))
        || this.audience.some(a => a !== player && a.emoji === AGWITCH_EMOJI && /agwitch/i.test(a.name));
      if (!anotherAgwitchHasIt) return false;
    }
    if (!this.availableEmojis.has(newEmoji) || !isEmojiEligible(player.name, newEmoji, this.customEmojiMap)) return false;
    if (player.emoji) this.availableEmojis.add(player.emoji);
    this.availableEmojis.delete(newEmoji);
    player.emoji = newEmoji;
    return true;
  }

  updateSettings(newSettings) {
    if (!newSettings || typeof newSettings !== 'object') return false;
    if (this.state === STATES.LOBBY) {
      Object.assign(this.settings, newSettings);
      this.totalRounds = this.settings.rounds;
      return true;
    }
    const livePatch = {};
    for (const [key, value] of Object.entries(newSettings)) {
      if (LIVE_SAFE_SETTINGS.has(key)) livePatch[key] = value;
    }
    if (Object.keys(livePatch).length === 0) return false;
    Object.assign(this.settings, livePatch);
    return true;
  }

  startGame(allRoundAssignments) {
    if (this.state !== STATES.LOBBY) return false;

    // Disconnected players keep their seat, so only CONNECTED players are
    // expected in the assignment payload. The host builds assignments from
    // connected players; comparing against this.players.length would fail
    // whenever a seat is held by a disconnected player.
    const connectedPlayers = this.players.filter(p => p.connected);
    if (connectedPlayers.length < config.MIN_PLAYERS) return false;

    // Support both: array of arrays (new) or single flat array (backward compat)
    const roundList = Array.isArray(allRoundAssignments?.[0])
      ? allRoundAssignments
      : [allRoundAssignments];

    if (roundList.length < 1) return false;

    // Same-video mode: each round has a single clipId, expand to all connected players
    const firstItem = roundList[0]?.[0];
    const isSameVideoData = roundList[0]?.length === 1 && firstItem?.clipId && !firstItem?.playerId;
    const sameVideoMode = this.settings.sameVideoMode || isSameVideoData;

    // Validate EVERYTHING before mutating state. A failed start must leave the
    // room in LOBBY so the host can kick/fix and retry; mutating first left the
    // room stuck in DUB with no rounds.
    if (sameVideoMode) {
      for (let r = 0; r < roundList.length; r++) {
        if (!roundList[r]?.[0]?.clipId) return false;
      }
    } else {
      const connectedIds = new Set(connectedPlayers.map(p => p.id));
      for (const assignments of roundList) {
        if (!Array.isArray(assignments)) return false;
        const assignedIds = new Set(assignments.map(a => a.playerId));
        for (const id of connectedIds) {
          if (!assignedIds.has(id)) return false;
        }
      }
    }

    this.state = STATES.DUB;
    this.currentRound = 1;
    this.rounds = [];

    if (sameVideoMode) {
      for (let r = 0; r < roundList.length; r++) {
        const clipId = roundList[r][0].clipId;
        const playbackOrder = connectedPlayers.map(p => p.id);
        for (let i = playbackOrder.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [playbackOrder[i], playbackOrder[j]] = [playbackOrder[j], playbackOrder[i]];
        }
        this.rounds.push({
          round: r + 1,
          assignments: connectedPlayers.map(p => ({
            playerId: p.id,
            clipId,
            recordingPath: null,
            transcriptSegments: null,
            submitted: false,
            skipped: false,
            recordingStarted: false,
            recordingReady: false,
          })),
          playbackOrder,
          votes: [],
          voteSubmitted: new Set(),
          results: null,
        });
      }
    } else {
      // Normal mode: each assignment has playerId and clipId. Extra assignments
      // for disconnected seats are allowed (the host may still think they are
      // connected during the grace window); they are skipped later if absent.
      for (let r = 0; r < roundList.length; r++) {
        const assignments = roundList[r];
        const playbackOrder = assignments.map(a => a.playerId);
        for (let i = playbackOrder.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [playbackOrder[i], playbackOrder[j]] = [playbackOrder[j], playbackOrder[i]];
        }
        this.rounds.push({
          round: r + 1,
          assignments: assignments.map(a => ({
            playerId: a.playerId,
            clipId: a.clipId,
            recordingPath: null,
            transcriptSegments: null,
            submitted: false,
            skipped: false,
            recordingStarted: false,
            recordingReady: false,
          })),
          playbackOrder,
          votes: [],
          voteSubmitted: new Set(),
          results: null,
        });
      }
    }

    this.totalRounds = roundList.length;
    return true;
  }

  submitRecording(playerId, recordingPath) {
    if (this.state !== STATES.DUB && this.state !== STATES.PLAYBACK) return false;
    const round = this.currentRoundData;
    if (!round) return false;
    const assignment = round.assignments.find(a => a.playerId === playerId);
    if (!assignment || assignment.submitted) return false;
    assignment.recordingPath = recordingPath;
    assignment.submitted = true;
    assignment.recordingStarted = false;
    assignment.recordingReady = false;
    return true;
  }

  startRecording(playerId) {
    const round = this.currentRoundData;
    if (!round) return false;
    const assignment = round.assignments.find(a => a.playerId === playerId);
    if (!assignment || assignment.submitted) return false;
    assignment.recordingStarted = true;
    return true;
  }

  completeRecording(playerId) {
    const round = this.currentRoundData;
    if (!round) return false;
    const assignment = round.assignments.find(a => a.playerId === playerId);
    if (!assignment || assignment.submitted) return false;
    assignment.recordingStarted = false;
    assignment.recordingReady = true;
    return true;
  }

  skipRecording(playerId) {
    const round = this.currentRoundData;
    if (!round) return false;
    const assignment = round.assignments.find(a => a.playerId === playerId);
    if (!assignment) return false;
    assignment.skipped = true;
    assignment.submitted = true;
    assignment.recordingStarted = false;
    assignment.recordingReady = false;
    return true;
  }

  recordingReadyPlayers() {
    const round = this.currentRoundData;
    if (!round) return [];
    return round.assignments.filter(a => a.recordingReady && !a.submitted).map(a => a.playerId);
  }

  allRecordingsSubmitted() {
    const round = this.currentRoundData;
    if (!round) return true;
    const connectedPlayerIds = new Set(this.players.filter(p => p.connected).map(p => p.id));
    return round.assignments
      .filter(a => connectedPlayerIds.has(a.playerId))
      .every(a => a.submitted);
  }

  updateVote(voterId, { bestPlayerId, bonusType, bonusPlayerId } = {}) {
    if (this.state !== STATES.VOTING) return false;
    const round = this.currentRoundData;
    if (!round) return false;

    const vote = { voterId };
    let hasChanges = false;

    if (bestPlayerId !== undefined && bestPlayerId !== null) {
      const bestAssignment = round.assignments.find(a => a.playerId === bestPlayerId);
      if (!bestAssignment || bestAssignment.skipped) return false;
      if (bestAssignment.playerId === voterId) return false;
      vote.bestPlayerId = bestPlayerId;
      hasChanges = true;
    }

    if (bonusType !== undefined && bonusType !== null && bonusPlayerId !== undefined && bonusPlayerId !== null) {
      if (!BONUS_TYPES.includes(bonusType)) return false;
      const bonusAssignment = round.assignments.find(a => a.playerId === bonusPlayerId);
      if (!bonusAssignment || bonusAssignment.skipped) return false;
      if (bonusAssignment.playerId === voterId) return false;
      vote.bonusType = bonusType;
      vote.bonusPlayerId = bonusPlayerId;
      hasChanges = true;
    }

    // Remove existing vote from this voter (only after validation passes)
    round.votes = round.votes.filter(v => v.voterId !== voterId);

    if (hasChanges) {
      round.votes.push(vote);
    }

    return true;
  }

  submitVote(voterId) {
    const round = this.currentRoundData;
    if (!round || this.state !== STATES.VOTING) return false;
    round.voteSubmitted.add(voterId);
    return true;
  }

  // Drop a voter's ballot from a specific round. Used when an audience member
  // leaves or their grace period expires, so a departed member can't keep
  // scoring. The round is passed in rather than read from currentRoundData
  // because the game may have moved on since the member disconnected.
  clearVote(voterId, round = this.currentRoundData) {
    if (!round) return false;
    round.votes = round.votes.filter(v => v.voterId !== voterId);
    return round.voteSubmitted.delete(voterId);
  }

  allVotesSubmitted() {
    const round = this.currentRoundData;
    if (!round) return true;
    const requiredIds = new Set(this.players.filter(p => p.connected).map(p => p.id));
    if (this.settings.waitForAudienceVotes) {
      for (const a of this.audience.filter(a => a.connected)) requiredIds.add(a.id);
    }
    let submitted = 0;
    for (const vid of round.voteSubmitted) if (requiredIds.has(vid)) submitted++;
    return submitted >= requiredIds.size;
  }

  calculateResults() {
    const round = this.currentRoundData;
    if (!round) return null;
    if (round.results) return round.results;

    const playerPoints = {};

    for (const a of round.assignments) {
      playerPoints[a.playerId] = 0;
    }

    for (const vote of round.votes) {
      if (!vote) continue;
      if (vote.bestPlayerId) {
        playerPoints[vote.bestPlayerId] = (playerPoints[vote.bestPlayerId] || 0) + this.settings.bestVotePoints;
      }
      if (vote.bonusPlayerId && vote.bonusType) {
        playerPoints[vote.bonusPlayerId] = (playerPoints[vote.bonusPlayerId] || 0) + this.settings.bonusVotePoints;
      }
    }

    for (const a of round.assignments) {
      const player = this.players.find(p => p.id === a.playerId);
      if (player) {
        player.score += playerPoints[a.playerId] || 0;
      }
    }

    // Accumulate emoji totals per player
    for (const vote of round.votes) {
      if (vote.bestPlayerId) {
        if (!this.playerEmojiTotals[vote.bestPlayerId]) {
          this.playerEmojiTotals[vote.bestPlayerId] = { best: 0, wtf: 0, eww: 0, love: 0 };
        }
        this.playerEmojiTotals[vote.bestPlayerId].best++;
      }
      if (vote.bonusType && vote.bonusPlayerId) {
        if (!this.playerEmojiTotals[vote.bonusPlayerId]) {
          this.playerEmojiTotals[vote.bonusPlayerId] = { best: 0, wtf: 0, eww: 0, love: 0 };
        }
        this.playerEmojiTotals[vote.bonusPlayerId][vote.bonusType]++;
      }
    }

    const results = {
      round: this.currentRound,
      playerPoints,
      playerClips: Object.fromEntries(
        round.assignments.map(a => [a.playerId, a.clipId])
      ),
      voteDetails: round.votes.map(v => ({
        voterId: v.voterId,
        bestPlayerId: v.bestPlayerId,
        bonusType: v.bonusType,
        bonusPlayerId: v.bonusPlayerId,
      })),
      scores: this.players
        .map(p => ({ id: p.id, name: p.name, score: p.score }))
        .sort((a, b) => b.score - a.score),
    };

    round.results = results;
    return results;
  }

  calculateAwards() {
    const awards = [];
    const bonusConfig = [
      { type: 'wtf', title: 'Fucked Up', emoji: '😡' },
      { type: 'eww', title: 'Gross', emoji: '🤢' },
      { type: 'love', title: 'Beloved', emoji: '❤️' },
    ];

    for (const config of bonusConfig) {
      let maxCount = 0;
      for (const playerId in this.playerEmojiTotals) {
        const count = this.playerEmojiTotals[playerId][config.type] || 0;
        if (count > maxCount) maxCount = count;
      }

      if (maxCount < 2) continue;

      const winners = [];
      for (const playerId in this.playerEmojiTotals) {
        if ((this.playerEmojiTotals[playerId][config.type] || 0) === maxCount) {
          const player = this.players.find(p => p.id === playerId);
          if (player) {
            winners.push({ playerId: player.id, name: player.name, count: maxCount });
          }
        }
      }

      if (winners.length === 0) continue;

      awards.push({
        type: config.type,
        title: config.title,
        emoji: config.emoji,
        winners,
      });
    }

    return awards;
  }

  advanceToNextRound() {
    if (this.currentRound >= this.totalRounds) return false;
    this.currentRound++;
    this.state = STATES.DUB;
    return true;
  }

  setState(newState) {
    if (Object.values(STATES).includes(newState)) {
      this.state = newState;
    }
  }

  get currentRoundData() {
    return this.rounds[this.currentRound - 1] || null;
  }

  resetForNewGame() {
    this.state = STATES.LOBBY;
    this.currentRound = 0;
    this.rounds = [];
    this.usedClipIds = new Set();
    this._kickedPlayers = [];
    this.playerEmojiTotals = {};
    const customEmojiNames = this.customEmojiPool.map(e => e.name);
    this.availableEmojis = new Set([...customEmojiNames, ...EMOJI_POOL, SECRET_EMOJI, KIMBO_EMOJI, DIB_EMOJI, AGWITCH_EMOJI, FROG_EMOJI, DUKE_EMOJI]);
    delete this._pendingPauseRequest;
    // A pause belongs to a phase. Clear it (and its saved countdown) on the way
    // back to the lobby / a new game so it can never leak into the next game.
    this._paused = false;
    delete this._pausedRemaining;
    delete this._pausedPhase;
    this._pauseRequestDenied = new Set();
    for (const p of this.players) {
      p.score = 0;
      if (p.emoji) this.availableEmojis.delete(p.emoji);
    }
    for (const a of this.audience) {
      if (a.emoji) this.availableEmojis.delete(a.emoji);
    }
  }

  resetForLobby() {
    this.state = STATES.LOBBY;
    this.currentRound = 0;
    this.rounds = [];
    this._kickedPlayers = [];
    this.playerEmojiTotals = {};
    const customEmojiNames = this.customEmojiPool.map(e => e.name);
    this.availableEmojis = new Set([...customEmojiNames, ...EMOJI_POOL, SECRET_EMOJI, KIMBO_EMOJI, DIB_EMOJI, AGWITCH_EMOJI, FROG_EMOJI, DUKE_EMOJI]);
    delete this._pendingPauseRequest;
    // A pause belongs to a phase. Clear it (and its saved countdown) on the way
    // back to the lobby / a new game so it can never leak into the next game.
    this._paused = false;
    delete this._pausedRemaining;
    delete this._pausedPhase;
    this._pauseRequestDenied = new Set();
    for (const p of this.players) {
      p.score = 0;
      if (p.emoji) this.availableEmojis.delete(p.emoji);
    }
    for (const a of this.audience) {
      if (a.emoji) this.availableEmojis.delete(a.emoji);
    }
  }

  toPublic() {
    const customEmojiNames = this.customEmojiPool.map(e => e.name);
    const result = {
      roomCode: this.roomCode,
      state: this.state,
      players: this.players.map(p => ({
        id: p.id,
        name: p.name,
        emoji: p.emoji,
        connected: p.connected,
        score: p.score,
      })),
      audience: this.audience.map(a => ({
        id: a.id,
        name: a.name,
        emoji: a.emoji,
        connected: a.connected,
        // playerUuid deliberately NOT broadcast: it is the secret that proves
        // identity for uuid-gated adoption (findAdoptableMember), so only the
        // member's own browser and the server may know it.
      })),
      kickedPlayers: this._kickedPlayers.map(k => ({ playerUuid: k.playerUuid, name: k.name })),
      settings: { ...this.settings },
      currentRound: this.currentRound,
      totalRounds: this.totalRounds,
      usedClipIds: Array.from(this.usedClipIds),
      playerEmojiTotals: this.playerEmojiTotals,
      votingEverEnabled: this.votingEverEnabled,
      emojiPool: [...customEmojiNames, ...EMOJI_POOL, SECRET_EMOJI, KIMBO_EMOJI, DIB_EMOJI, AGWITCH_EMOJI, FROG_EMOJI, DUKE_EMOJI],
      customEmojiMap: this.customEmojiMap,
    };

    if (this.state !== STATES.LOBBY && this.currentRoundData) {
      result.currentRoundSubmissions = {};
      for (const a of this.currentRoundData.assignments) {
        result.currentRoundSubmissions[a.playerId] = {
          submitted: a.submitted,
          skipped: a.skipped,
        };
      }
      result.voteSubmitted = Array.from(this.currentRoundData.voteSubmitted);
    }

    return result;
  }
}

module.exports = {
  GameState,
  STATES,
  BONUS_TYPES,
  isEmojiEligible,
  buildEmojiSecretInfo,
  customSecretNames,
  stripSecretSerial,
  BUILTIN_SECRET_NAMES,
};



