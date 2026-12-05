# Custom Emoji Guidelines

Drop PNG or SVG files into this folder to add custom emojis to the game. The server scans this folder at startup. The host serves these files directly via `/custom-emoji/<filename>`; player devices get a generated 128×128 px variant of each raster emoji (see **Notes**) so a lobby doesn't download tens of megabytes.

Two examples ship with the app so you have a template to work from — `WhackyHub.png` (a regular emoji anyone can pick) and `SECRET_boi.png` (a *secret* emoji only "boi" names can pick). Replace or delete them and drop in your own; the folder is yours.

## File Format

- **Format**: PNG (transparency supported) or SVG (vector). WebP also works.
- **Resolution**: 128×128 to 256×256 px recommended for PNGs (square, 1:1 aspect ratio). For SVGs, use a square viewBox for consistent rendering.
- **Minimum**: 64×64 px (recommended).
- **Max filesize**: ~500 KB per emoji (smaller = faster loading).
- **Not supported**: `.ico`, `.gif`, `.jpg`, `.jpeg`. These are skipped at startup. Convert them to
  PNG first — an `.ico` usually stores its large frames as embedded PNGs, which can be extracted
  losslessly.
- **Naming**: Filename (minus extension) becomes the emoji name/key. Case is preserved for display but matching is case-insensitive.
- **SVG handling**: SVG files are served as-is with no resizing, padding, or rasterization.

## Special Emoji Patterns

Secret emojis are **cumulative**: adding one does not remove anything. A player who is eligible for a
secret gets *all* matching options at once (so `boi.png` in this folder adds a variant next to the
built-in 😎 — the built-in stays selectable for the same names). Everyone else never sees it.

| Filename Pattern | Behavior |
|-----------------|----------|
| `boi.png` | **Extra** secret variant of 😎. Eligible for names containing "boi" (case-insensitive), same audience as the built-in 😎. |
| `kimbo.png` or `pussy.png` | **Extra** secret variant of 🍑. Eligible for names containing "kimbo" or "pussy". |
| `dib.png` | **Extra** secret variant of 🦖. Eligible for names containing "dib". |
| `agwitch.png` | **Extra** secret variant of the 🐀 (stays locked to "agwitch" names while that player holds it). |
| `frog.png` | **Extra** secret variant of 🐸. Eligible for names containing "frog". |
| `fatpussy.png` | **Extra** secret variant of 🍑. Eligible for names containing "fatpussy". |
| `duke.png` | **Extra** secret variant of 💀. Eligible for names containing "duke". |
| `SECRET_<key>.png` | Creates a **custom secret emoji**. Eligible for names containing `<key>` (case-insensitive). Example: `SECRET_vip.png` → only names containing "vip" can pick it. |
| `SECRET_<key>_<digits>.png` | Same, plus a trailing `_1`, `_2`, … is treated as a serial number so the *base* key also matches: `SECRET_vip_2.png` unlocks names containing "vip_2" **or** plain "vip". |
| Any other `.png` | Regular custom emoji. Anyone can pick it. No restrictions. |

**Name matching**: names may only contain letters, digits and spaces, so a key like `very_vip` also
matches the display name "very vip" (the `_`/space distinction is ignored). Matching is substring-based:
`SECRET_dib.png` unlocks any name containing "dib". Each secret is single-pick per game.

## How It Works

1. Place PNG files in this folder.
2. Restart the Whacky Dub app (server boots scan the folder once).
3. A 128×128 px variant is generated for player devices; the host keeps using your original file.
4. Custom emojis appear in the emoji picker for all players.
5. Secret emojis (`boi.png`-style builtin names or the `SECRET_*` pattern) are hidden from players who
   aren't eligible for them; the server rejects their claim anyway if a client asks for one directly.
   Once someone claims a secret, everyone in the lobby sees it on their chip (the built-in 😎 works the
   same way) — eligibility only decides who may *select* it.

## Examples

```
CustomEmojis/
├── boi.png                    # Extra variant for "boi" names (built-in 😎 stays available too)
├── SECRET_vip.svg             # Custom secret for "vip" names (SVG)
├── SECRET_vip_2.svg           # Second "vip" secret — also matches plain "vip" names
├── SECRET_admin.png           # Custom secret for "admin" names
├── party.svg                  # Regular emoji, anyone can pick (SVG)
├── cool.png                   # Regular emoji
└── myface.png                 # Regular emoji
```

## Notes

- **Case-insensitive matching**: `BoI.png`, `boi.png`, and `BOI.PNG` are treated as the same key (first one wins, others skipped with warning).
- **No subdirectories**: Only flat image files in this folder are scanned.
- **Updates require restart**: Adding/removing files requires restarting the app. Replacing a file also updates its `?v=` cache-bust parameter, so browsers pick up the new image without a manual refresh.
- **Player variants**: raster PNG/WebP files are resized to 128×128 px (palette PNG) into the app's `cache/emojis-small` folder for player devices, which only ever render them at 16–24 px. That folder is derived data — delete it freely; it is rebuilt on the next boot. SVGs are served as-is to everyone.
- **Fallback**: If a custom emoji fails to load, the browser falls back to the standard unicode emoji (for builtin replacements) or shows the alt text.
- **CSS sizing**: Emojis render at 24×24px in the picker grid; elsewhere they scale with text (1em).

## Persistence

This folder is preserved across app updates (like `Sound Effects/`, `Music/`, and `CustomPacks/`). The NSIS installer excludes it from removal during upgrades. The two shipped examples are re-copied on every update, so deleting them only lasts until the next update — delete or overwrite them if you don't want them.