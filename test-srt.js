/* SRT speaker-label parsing.
 * Run: node test-srt.js
 * Covers game/SrtParser.js splitSpeakerLine / parseScriptText: the name-shaped
 * character allowlist ("Ben & Jerry", `"Singer"`, "ALFRED (on phone)",
 * "Unhip Dude #1", "2nd Man", ...), Unicode normalization (NFC, NBSP, CR-only),
 * SRT formatting tags, speaker-only cue merging, and the prose false-positive
 * guards that must stay unmatched (! ? , ; * before a colon).
 */

const { parseSrtContent, splitSpeakerLine, SPEAKER_MAX_NAME } = require('./game/SrtParser');

let failures = 0;
function check(label, cond, extra) {
  if (cond) {
    console.log(`  PASS  ${label}`);
  } else {
    failures++;
    console.log(`  FAIL  ${label}${extra !== undefined ? ` -> ${JSON.stringify(extra)}` : ''}`);
  }
}

// Build a minimal two-cue file: the cue under test, then a dub cue so the
// "speaker-only label" merge has something to attach to.
function cue(text) {
  return `1\n00:00:01,000 --> 00:00:02,000\n${text}\n`;
}
function withDub(text) {
  return cue(text) + `\n2\n00:00:03,000 --> 00:00:04,000\n[insert riff here]\n`;
}
function speakerOf(text) {
  const segments = parseSrtContent(withDub(text));
  return segments[0].script[0].speaker;
}
function lineOf(text) {
  const segments = parseSrtContent(withDub(text));
  return segments[0].script[0].lines[0];
}

console.log('\n1. Name-shaped labels are recognised');
{
  const names = [
    'Bob',
    'Dr. Bob',
    "O'Brien",
    'Jean-Luc',
    'very_vip',
    'Ben & Jerry',
    '"Singer"',
    'ALFRED (on phone)',
    'Unhip Dude #1',
    'AC/DC',
    'C+C Music Factory',
    'BUTCHER 2/3',
    '2nd Man',
    '77 Bombay Street',
    '[Speaker On Stage]',
    'Émile',
    'Иван',
    '中文',
    '’Lil',
    'Anne–Marie', // en dash
  ];
  for (const name of names) {
    check(`"${name}:"`, speakerOf(`${name}: hello`) === name, speakerOf(`${name}: hello`));
  }
}

console.log('\n2. Label is captured verbatim, text is separated');
{
  check('quotes kept', speakerOf('"Singer": hello') === '"Singer"');
  check('rest of line kept', lineOf('"Singer": I know you want it') === 'I know you want it');
  check('second colon preserved', lineOf('Bob: he said: no') === 'he said: no');
  check('no leading-space loss in text', lineOf('Bob:   spaced') === 'spaced');
}

console.log('\n3. Prose punctuation still disqualifies a label');
{
  const prose = [
    "Look! It's 8:00!",
    'Aber, wenn ich mehr als vier schaffe:',
    '*bye :)',
    'Wait; what: hmm',
    'Rock (and roll)?: yes',
  ];
  for (const line of prose) {
    const segments = parseSrtContent(withDub(line));
    const first = segments[0].script[0];
    check(`"${line}" stays inline`, first.speaker === null, first);
  }
  // Pre-existing behaviour: a plain-word sentence with a colon still looks
  // like a label. Pinned so a future change is a deliberate decision.
  check('"Warning: keep away" → speaker "Warning"', speakerOf('Warning: keep away') === 'Warning');
}

console.log('\n4. Unicode + whitespace normalization');
{
  check('NFD name (e + combining acute)', speakerOf('Jose\u0301: hello') === 'Jos\u00e9');
  check('NBSP before colon parses', speakerOf('Bob\u00a0: hello').trim() === 'Bob');
  check('NBSP inside name', speakerOf('Ben\u00a0& Jerry: hi').replace(/\u00a0/g, ' ') === 'Ben & Jerry');
  check('zero-width space inside name', speakerOf('Bob\u200b: hi') === 'Bob');
  check('CR-only line endings',
    parseSrtContent('1\r00:00:01,000 --> 00:00:02,000\rBob: hello\r').map(s => s.script[0].speaker)[0] === 'Bob');
  const bom = '\uFEFF1\n00:00:01,000 --> 00:00:02,000\nBob: hello\n';
  check('BOM does not eat the first cue', parseSrtContent(bom).length === 1);
}

console.log('\n5. SRT formatting tags');
{
  check('<b> wrapper', speakerOf('<b>Bob:</b> hello') === 'Bob');
  check('<i> wrapper', speakerOf('<i>Bob:</i> hello') === 'Bob');
  check('<font> wrapper', speakerOf('<font color="#FFFFFF">Bob:</font> hello') === 'Bob');
  check('tag-only line does not become a label', parseSrtContent(withDub('<i>hello there</i>'))[0].script[0].speaker === null);
}

console.log('\n6. Speaker-only cues merge into the next cue with content');
{
  const merged = parseSrtContent(
    '1\n00:00:01,000 --> 00:00:02,000\nBen & Jerry:\n\n' +
    '2\n00:00:03,000 --> 00:00:04,000\n[insert riff here]\n'
  );
  check('label-only cue is removed', merged.length === 1, merged.length);
  check('label is attached to the next cue', merged[0].script[0].speaker === 'Ben & Jerry', merged[0].script[0]);

  const notMerged = parseSrtContent(
    '1\n00:00:01,000 --> 00:00:02,000\nBob!:\n\n' +
    '2\n00:00:03,000 --> 00:00:04,000\nhello there\n'
  );
  check('blocked label is not merged', notMerged.length === 2, notMerged.length);
  check('blocked label stays in the displayed text', notMerged[0].text === 'Bob!:');
}

console.log('\n7. Multiple speakers in one cue');
{
  const segments = parseSrtContent(withDub('Bob: one\nJill: two'));
  const blocks = segments[0].script;
  check('two blocks', blocks.length === 2, blocks);
  check('first speaker', blocks[0].speaker === 'Bob' && blocks[0].lines[0] === 'one', blocks[0]);
  check('second speaker', blocks[1].speaker === 'Jill' && blocks[1].lines[0] === 'two', blocks[1]);
}

console.log('\n8. No speaker at all falls back to a single block');
{
  const segments = parseSrtContent(withDub('just some narration\nand a second line'));
  const blocks = segments[0].script;
  check('one block', blocks.length === 1, blocks);
  check('speaker is null', blocks[0].speaker === null);
  check('lines preserved', blocks[0].lines.length === 2 && blocks[0].lines[0] === 'just some narration', blocks[0]);
}

console.log('\n9. splitSpeakerLine guards');
{
  check('no colon → null', splitSpeakerLine('no colon here') === null);
  check('colon first → null', splitSpeakerLine(': hello') === null);
  check('no letter → null', splitSpeakerLine('2024: hi') === null);
  check(`longer than ${SPEAKER_MAX_NAME} chars → null`,
    splitSpeakerLine('A'.repeat(SPEAKER_MAX_NAME + 1) + ': hi') === null);
  check('label + no text → rest empty', splitSpeakerLine('Bob:').rest === '');
  check('tab after colon is consumed', splitSpeakerLine('Bob:\there').rest === 'here');
}

console.log('\n10. Dub markers still work alongside labels');
{
  const segments = parseSrtContent(withDub('Bob: [male_dub]'));
  check('isDub set', segments[0].isDub === true);
  check('display text is [Missing Audio]', segments[0].text === '[Missing Audio]', segments[0].text);
  check('speaker still parsed', segments[0].script[0].speaker === 'Bob', segments[0].script[0]);
}

console.log(failures === 0 ? '\nAll SRT speaker checks passed.' : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
