const fs = require('fs');

function parseSrt(filePath) {
  const content = fs.readFileSync(filePath, 'utf-8');
  return parseSrtContent(content);
}

function parseSrtContent(content) {
  const segments = [];
  const normalized = content.trim().replace(/\r\n/g, '\n');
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

    const text = lines.slice(2).join('\n').trim().replace(/<\/?b>/gi, '');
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
    const speakerOnlyMatch = seg.text.match(/^(\p{L}[\p{L}0-9 _'.-]*):\s*$/u);
    if (speakerOnlyMatch) {
      for (let j = i + 1; j < segments.length; j++) {
        const next = segments[j];
        const hasContent = next.script && next.script.some(b => b.lines.some(l => l.trim()));
        if (hasContent) {
          if (next.script[0]?.speaker === null) {
            next.script[0].speaker = speakerOnlyMatch[1];
          }
          break;
        }
      }
      segments.splice(i, 1);
      i--;
      continue;
    }
    seg.text = seg.text.replace(/^[\p{L}][\p{L}0-9 _'.-]*:\s*/u, '');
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

    const speakerMatch = trimmed.match(/^(\p{L}[\p{L}0-9 _'.-]*):\s*(.*)/u);
    if (speakerMatch) {
      flush();
      currentSpeaker = speakerMatch[1];
      const rest = speakerMatch[2].trim();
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

module.exports = { parseSrt, parseSrtContent };
