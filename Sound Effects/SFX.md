# Whacky Dub — Sound Effects Spec

This folder holds the audience/voting sound effects. The server normalizes them
once on startup, then serves them through `/sound-effects` so the audience page can
play them on button presses and during voting.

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

On server startup every file is decoded, loudness-normalized, and re-encoded **in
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

## Duration cap

- Effects are capped at **2.4 seconds**. Longer files are truncated at load time
  (both in the server config `SOUND_EFFECTS_MAX_DURATION: 2.4` and the audience
  client cap `AUDIENCE_SFX_MAX_DURATION: 2400` ms). Author effects under ~2.4s.

## Naming convention

- `FuckedUp_1` – the "WTF / messed up" button
- `Gross_1` – the "eww / gross" button
- `Beloved_1` – the "love it" button
- `Winner_1` – the winner celebration sound (played on the host after the winner is announced)

The `_1` files are the defaults. Extra numbered files (`FuckedUp_2`, `Gross_2`, …)
form a random pool for that button; the same file is never played twice in a row.
Files are picked at the top level of this folder only (no subfolders).

## Adding sounds

1. Drop a file into this folder using the naming convention above.
2. Restart the server. On startup it normalizes the new file (this can take a few
   seconds) and it becomes part of the pool immediately.
3. No further steps — audience and host pick it up on their next load.
