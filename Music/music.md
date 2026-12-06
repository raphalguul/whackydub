# Whacky Dub — Background Music Spec

This folder holds the host-only background music tracks. The server normalizes them
once on startup, then serves them through `/music` so the host page can play
phase music (Lobby, Dub, Voting, End-of-game).

## File format (required)

Supported extensions:

- `.wav`
- `.mp3`
- `.ogg`
- `.flac`
- `.aac`
- `.m4a`
- `.webm`
- `.opus` (server-side accepted)

On server startup every track is decoded, loudness-normalized, and re-encoded **in
place** (original file is overwritten and renamed to `.mp3`). If your file is already
done, the server skips it. A `.normalized.json` manifest (keyed by file size + mtime +
encode version) tracks which files are already done.

Normalization targets:

- Sample rate: **44.1 kHz**
- Loudness: **-20 LUFS** (fixed)
- LRA: 7 LU
- True peak: **-1 dBTP** (with a `0.95` limiter)
- Stereo: preserved
- Output format: **MP3 (libmp3lame), 128 kbps** — every supported input is re-encoded
  to this, so input files can be any format above (any bitrate/quality)
- Embedded album art is stripped (`-vn`)

So you can drop in a large `.flac`, `.wav`, `.opus`, or a high-bitrate `.mp3` and it
will be compacted to a ~128 kbps MP3 automatically.

## Naming convention

- `Lobby_1` – plays in the lobby (and while the host waits before a game starts)
- `Dub_1` – plays during the recording/dub phase (never while the host video is playing)
- `Voting_1` – plays while voting is open and persists through the round results
- `End_1` – plays after the winner announcement at the end of a game

The `_1` files are the defaults. Extra numbered files (`Lobby_2`, `Lobby_3`, …)
form a random pool for that phase: the host shuffles the pool and plays it through
once before reshuffling, and the track that just finished never starts the next
cycle. Files are picked at the top level of this folder only (no subfolders).

## Playback behavior

- No length cap. A track plays through once; when it ends the host picks another
  track from the same phase pool and plays that, for as long as the phase lasts
  (inclusive end).
- A phase pool with a **single** track loops that track seamlessly instead (nothing
  else to rotate to).
- **No crossfade between tracks.** There is a short gap while the next track is
  fetched/decoded, then it fades in from silence.
- Decoded tracks are kept fully in memory while playing (`decodeAudioData`), so a
  large or high-bitrate file uses more RAM on the host.
- Music only ever plays on the host — players/audience never hear it.

## Adding music

1. Drop a file into this folder using the naming convention above.
2. Restart the server. On startup it normalizes the new file (this can take a few
   seconds) and it becomes part of the pool immediately.
3. No further steps — the host picks it up on its next load.
