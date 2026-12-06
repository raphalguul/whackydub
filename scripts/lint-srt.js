#!/usr/bin/env node
/* SRT speaker-label linter.
 * Run: node scripts/lint-srt.js [dir ...]
 *
 * Scans clip subtitles for cues whose displayed text still looks like
 * "Name: text" — i.e. speaker labels game/SrtParser.js could NOT recognise —
 * and reports the exact codepoint that disqualified each one, so a pack with a
 * weird character in a character name can be diagnosed in one command.
 *
 * With no arguments it scans the repo's CustomPacks plus the Steam Workshop
 * path from the app's settings.json (if present). Read-only.
 */

const fs = require('fs');
const path = require('path');
const {
  parseSrtContent,
  SPEAKER_CHAR_OK,
  SPEAKER_MAX_NAME,
} = require('../game/SrtParser');

// Punctuation that is intentionally NOT allowed in a speaker label: a line
// with one of these before the colon is prose, not "Name: text".
const PROSE_CHARS = new Set(['!', '?', ',', ';', '*', '<', '>', '=', '%', '$', '@', '^', '|', '~', '\\', '{', '}']);

function defaultRoots() {
  const roots = [];
  const custom = path.join(__dirname, '..', 'CustomPacks');
  if (fs.existsSync(custom)) roots.push(custom);

  const appData = process.env.APPDATA || (process.env.HOME ? path.join(process.env.HOME, '.config') : null);
  if (appData) {
    const settingsFile = path.join(appData, 'whacky-dub', 'settings.json');
    try {
      const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
      if (settings.workshopPath && fs.existsSync(settings.workshopPath)) roots.push(settings.workshopPath);
    } catch {
      /* no settings file / unreadable — fine */
    }
  }
  return roots;
}

function collectSrtFiles(root) {
  const files = [];
  (function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.srt$/i.test(entry.name)) files.push(full);
    }
  })(root);
  return files;
}

function cpLabel(ch) {
  return `${JSON.stringify(ch)} U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
}

const roots = process.argv.slice(2).length ? process.argv.slice(2) : defaultRoots();
if (roots.length === 0) {
  console.error('No roots to scan. Pass a folder: node scripts/lint-srt.js "D:\\path\\to\\packs"');
  process.exit(2);
}

const charHits = new Map(); // codepoint label -> { count, proseOnly, examples: [string] }
const trailingSpace = { count: 0, examples: [] };
const fullwidthColon = { count: 0, examples: [] };
let files = 0;
let cues = 0;
let unreadable = 0;
let suspicious = 0;

function addHit(label, ch, example) {
  let hit = charHits.get(label);
  if (!hit) {
    hit = { count: 0, proseOnly: PROSE_CHARS.has(ch), examples: [] };
    charHits.set(label, hit);
  }
  hit.count++;
  if (hit.examples.length < 3) hit.examples.push(example);
}

for (const root of roots) {
  console.log(`Scanning ${root}`);
  const srtFiles = collectSrtFiles(root);
  console.log(`  ${srtFiles.length} .srt file(s)`);

  for (const file of srtFiles) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf-8');
    } catch {
      unreadable++;
      continue;
    }
    files++;

    const short = path.relative(root, file);

    // Labels the parser rejected, still inline in a cue's displayed text.
    let segments;
    try {
      segments = parseSrtContent(content);
    } catch (err) {
      unreadable++;
      console.log(`  ! failed to parse ${short}: ${err.message}`);
      continue;
    }

    for (const segment of segments) {
      cues++;
      for (const block of segment.script || []) {
        for (const line of block.lines) {
          const ci = line.indexOf(':');
          if (ci <= 0 || ci > SPEAKER_MAX_NAME) continue;
          const prefix = line.slice(0, ci);
          if (!/\p{L}/u.test(prefix)) continue;

          const bad = [...new Set([...prefix].filter(ch => !SPEAKER_CHAR_OK.test(ch)))];
          if (bad.length === 0) continue; // name-shaped: either prose or handled

          suspicious++;
          const example = `${short}: ${line.slice(0, 90)}`;
          for (const ch of bad) addHit(cpLabel(ch), ch, example);
        }
      }
    }

    // Raw-line checks: things that are invisible once the label is parsed.
    for (const line of content.replace(/\r\n?/g, '\n').split('\n')) {
      const trimmed = line.trim();

      // A full-width colon never splits a label at all.
      const cj = trimmed.indexOf('：');
      if (cj > 0 && cj <= SPEAKER_MAX_NAME && /\p{L}/u.test(trimmed.slice(0, cj))) {
        fullwidthColon.count++;
        if (fullwidthColon.examples.length < 3) fullwidthColon.examples.push(`${short}: ${trimmed.slice(0, 90)}`);
      }

      // "Name :" parses, but the label keeps its trailing space for display.
      const ci = trimmed.indexOf(':');
      if (ci > 1 && ci <= SPEAKER_MAX_NAME + 1) {
        const prefix = trimmed.slice(0, ci);
        if (prefix.endsWith(' ') && /\p{L}/u.test(prefix) && [...prefix].every(ch => SPEAKER_CHAR_OK.test(ch))) {
          trailingSpace.count++;
          if (trailingSpace.examples.length < 3) trailingSpace.examples.push(`${short}: ${trimmed.slice(0, 90)}`);
        }
      }
    }
  }
}

const entries = [...charHits.entries()].sort((a, b) => b[1].count - a[1].count);
const realIssues = entries.filter(([, hit]) => !hit.proseOnly).reduce((sum, [, hit]) => sum + hit.count, 0);

console.log('');
console.log(`${files} file(s), ${cues} cue(s) scanned; ${suspicious} cue(s) still show a "Name:" prefix.`);
if (unreadable) console.log(`${unreadable} unreadable file(s).`);

if (entries.length === 0 && fullwidthColon.count === 0 && trailingSpace.count === 0) {
  console.log('No unrecognised speaker labels found.');
  process.exit(0);
}

console.log('\nOffending characters (blocked by SPEAKER_CHAR_OK):');
for (const [label, hit] of entries) {
  const tag = hit.proseOnly ? '  (prose punctuation — intentionally unmatched)' : '';
  console.log(`  ${String(hit.count).padStart(5)}  ${label}${tag}`);
  for (const example of hit.examples) console.log(`         ${example}`);
}

if (trailingSpace.count) {
  console.log(`\n${trailingSpace.count} label(s) have a space before the colon ("Name :") — parsed, but the space is kept in the name.`);
  for (const example of trailingSpace.examples) console.log(`         ${example}`);
}

if (fullwidthColon.count) {
  console.log(`\n${fullwidthColon.count} line(s) use a full-width colon (U+FF1A) — never splits a speaker label.`);
  for (const example of fullwidthColon.examples) console.log(`         ${example}`);
}

console.log(
  realIssues
    ? `\n${realIssues} cue(s) have a label blocked by a name-shaped-but-unsupported character.`
    : '\nOnly prose punctuation was reported — nothing to fix.'
);
process.exit(0);
