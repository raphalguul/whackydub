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
done, the server skips it.

## Duration cap

- Award effects are capped at **2.4 seconds**. Longer files are truncated at load time

## Naming convention

- `FuckedUp_1` – the "WTF / messed up" award
- `Gross_1` – the "eww / gross" award
- `Beloved_1` – the "love it" award
- `Winner_1` – the winner celebration sound

The `_1` files are the defaults. Extra numbered files (`FuckedUp_2`, `Gross_2`, …)
form a random pool for that effect.
Files are picked at the top level of this folder only (no subfolders).

## Adding sounds

1. Drop a file into this folder using the naming convention above.
2. Restart the server. On startup it normalizes the new file (this can take a few
   seconds) and it becomes part of the pool immediately.
3. No further steps — audience and host pick it up on their next load.
