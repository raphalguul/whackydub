const fs = require('fs');

// ── Speaker detection ───────────────────────────────────────
// A dub script line may carry a speaker label ("Bob: hello"). Detection is a
// curated allowlist rather than "anything before the colon": an ordinary
// sentence that happens to contain a colon must not lose its opening words to
// a bogus speaker. The set below is name-shaped — letters, combining marks,
// digits, spaces and the punctuation that actually appears in character names
// ("Ben & Jerry", "ALFRED (on phone)", "Unhip Dude #1", "AC/DC", `"Singer"`,
// "Dr. Bob", "2nd Man", "BUTCHER 2/3") — while prose punctuation
// (! ? , ; * < > = % $ @ ^ | ~ \ { }) disqualifies the line.
// Keep in sync with the stripSpeakers fallback in public/host/playback-engine.js.
const SPEAKER_CHAR_OK = /[\p{L}\p{M}\p{N}\p{Zs}\p{Pd}_'‘’"“”()\[\]#+\/.&]/u;
const SPEAKER_MAX_NAME = 40;
const SPEAKER_LINE_RE = /^([^\n:]+):[ \t]*(.*)/u;

// Invisible / typographic characters that break speaker matching but are either
// invisible or trivially equivalent to ASCII once rendered.
const INVISIBLE_CHARS_RE = /[\u200B-\u200D\uFEFF]/g;
const ODD_SPACE_CHARS_RE = /[\t\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g;

function normalizeContent(content) {
  return content
    .normalize('NFC') // decomposed accents (e + U+0301) → precomposed (é)
    .replace(/\r\n?/g, '\n') // CRLF, and CR-only files from old editors
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(ODD_SPACE_CHARS_RE, ' ')
    .trim();
}

/**
 * Split "Name: rest" into its speaker label and the remaining text.
 * The label is returned verbatim (quotes/brackets are kept for display).
 * @returns {{ name: string, rest: string } | null} null when the line is not
 *   speaker-prefixed, or when the label is not name-shaped.
 */
function splitSpeakerLine(line) {
  const m = line.match(SPEAKER_LINE_RE);
  if (!m) return null;
  const name = m[1];
  if (name.length > SPEAKER_MAX_NAME) return null;
  if (!/\p{L}/u.test(name)) return null; // must contain a letter somewhere
  for (const ch of name) {
    if (!SPEAKER_CHAR_OK.test(ch)) return null;
  }
  return { name, rest: m[2] };
}

function parseSrt(filePath) {
  const content = fs.readFileSync(filePath, 'utf-8');
  return parseSrtContent(content);
}

function parseSrtContent(content) {
  const segments = [];
  const normalized = normalizeContent(content);
  const blocks = normalized.split(/\n\n+/);

  for (const block of blocks) {
    const lines = block.trim().split('\n');
    if (lines.length < 3) continue;

    const index = parseInt(lines[0], 10);
    if (isNaN(index)) continue;

    const timeMatch = lines[1].match(
      /(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/
    );
    if (!timeMatch) continue;

    const startMs = toMs(timeMatch[1], timeMatch[2], timeMatch[3], timeMatch[4]);
    const endMs = toMs(timeMatch[5], timeMatch[6], timeMatch[7], timeMatch[8]);

    const text = lines
      .slice(2)
      .join('\n')
      .trim()
      // SRT formatting tags are cosmetic; strip the common ones so a wrapped
      // speaker label ("<i>Bob:</i> hi") is still recognised.
      .replace(/<\/?(?:b|i|u|font)\b[^>]*>/gi, '');
    const isDub = /\[(male|female)_dub\]|\[insert riff here\]/i.test(text);
    const displayText = text.replace(/\[(male|female)_dub\]|\[insert riff here\]/gi, '[Missing Audio]');

    segments.push({
      index,
      startMs,
      endMs,
      durationMs: endMs - startMs,
      text: displayText,
      isDub,
      script: parseScriptText(displayText),
    });
  }

  // Post-process: merge speaker-only segments and clean text
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];

    // A cue that contains nothing but "Name:" belongs to the next cue with
    // content (Dub Editor writes the label in its own cue). A cue whose label
    // has a non-name character is left alone and keeps the text inline.
    const speakerOnly = !seg.text.includes('\n') ? splitSpeakerLine(seg.text) : null;
    if (speakerOnly && speakerOnly.rest.trim() === '') {
      for (let j = i + 1; j < segments.length; j++) {
        const next = segments[j];
        const hasContent = next.script && next.script.some(b => b.lines.some(l => l.trim()));
        if (hasContent) {
          if (next.script[0]?.speaker === null) {
            next.script[0].speaker = speakerOnly.name;
          }
          break;
        }
      }
      segments.splice(i, 1);
      i--;
      continue;
    }

    // Strip the leading speaker label from the displayed text (script blocks
    // already carry it separately).
    const [firstLine, ...otherLines] = seg.text.split('\n');
    const speaker = splitSpeakerLine(firstLine);
    if (speaker) {
      seg.text = [speaker.rest, ...otherLines].join('\n').trim();
    }
  }

  return segments;
}

function parseScriptText(text) {
  const lines = text.split('\n');
  const blocks = [];
  let currentSpeaker = null;
  let currentLines = [];

  function flush() {
    if (currentLines.length > 0) {
      blocks.push({ speaker: currentSpeaker, lines: currentLines });
      currentLines = [];
    }
  }

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const speakerMatch = splitSpeakerLine(trimmed);
    if (speakerMatch) {
      flush();
      currentSpeaker = speakerMatch.name;
      const rest = speakerMatch.rest.trim();
      if (rest) currentLines.push(rest);
    } else {
      currentLines.push(trimmed);
    }
  }
  flush();

  const hasAnySpeaker = blocks.some(b => b.speaker !== null);
  if (!hasAnySpeaker) {
    const allLines = blocks.flatMap(b => b.lines);
    return [{ speaker: null, lines: allLines }];
  }

  return blocks;
}

function toMs(h, m, s, ms) {
  return (parseInt(h, 10) * 3600 + parseInt(m, 10) * 60 + parseInt(s, 10)) * 1000 + parseInt(ms, 10);
}

module.exports = {
  parseSrt,
  parseSrtContent,
  splitSpeakerLine,
  SPEAKER_CHAR_OK,
  SPEAKER_MAX_NAME,
};
