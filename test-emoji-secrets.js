/* Secret-emoji eligibility + claim enforcement.
 * Run: node test-emoji-secrets.js
 * Covers GameState.isEmojiEligible / claimEmoji (cumulative secrets — a custom
 * secret ADDS an option for its audience instead of replacing the builtin
 * unicode one), the SECRET_<key>[_<serial>] matching rules that
 * scanCustomEmojis puts on the wire, and a cross-check of the browser mirror in
 * public/shared/emoji.js so the two implementations cannot drift apart.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const {
  GameState,
  isEmojiEligible,
  buildEmojiSecretInfo,
  customSecretNames,
  stripSecretSerial,
} = require('./game/GameState');

let failures = 0;
function check(label, cond, extra) {
  if (cond) {
    console.log(`  PASS  ${label}`);
  } else {
    failures++;
    console.log(`  FAIL  ${label}${extra !== undefined ? ` -> ${JSON.stringify(extra)}` : ''}`);
  }
}

// The map shape scanCustomEmojis (server.js) builds: lowercase stem -> entry.
function makeMap(stems) {
  const map = {};
  for (const stem of stems) {
    const key = stem.toLowerCase();
    map[key] = { url: `/custom-emoji/${encodeURIComponent(stem)}.png`, ...buildEmojiSecretInfo(key) };
  }
  return map;
}

const MAP = makeMap([
  'boi',
  'kimbo',
  'agwitch',
  'SECRET_vip',
  'SECRET_boi_2',
  'SECRET_very_vip',
  'SECRET_2',
  'SECRET_a(b',
  'cool',
]);

console.log('\n1. buildEmojiSecretInfo classifies stems');
{
  check('boi.png -> builtin-secret', MAP.boi?.type === 'builtin-secret' && MAP.boi.builtinKey === 'boi');
  check('boi.png carries secretNames', JSON.stringify(MAP.boi?.secretNames) === JSON.stringify(['boi']), MAP.boi);
  check('kimbo.png keeps the kimbo|pussy alternation', JSON.stringify(MAP.kimbo?.secretNames) === JSON.stringify(['kimbo', 'pussy']), MAP.kimbo);
  check('SECRET_vip.png -> custom-secret', MAP.secret_vip?.type === 'custom-secret' && MAP.secret_vip.secretKey === 'vip');
  check('SECRET_boi_2.png -> custom-secret keyed boi_2', MAP.secret_boi_2?.secretKey === 'boi_2');
  check('cool.png -> regular with no secretNames', MAP.cool?.type === 'regular' && !('secretNames' in MAP.cool), MAP.cool);
  check('SECRET_.png (empty key) -> regular', buildEmojiSecretInfo('secret_').type === 'regular');
}

console.log('\n2. serial stripping / secret name variants');
{
  check('boi_2 strips to boi', stripSecretSerial('boi_2') === 'boi');
  check('boi_2_3 strips to boi', stripSecretSerial('boi_2_3') === 'boi');
  check('vip_2 strips to vip', stripSecretSerial('vip_2') === 'vip');
  check('bare key is not stripped', stripSecretSerial('vip') === null);
  check('trailing non-digits are not stripped', stripSecretSerial('very_vip') === null);
  check('digits-only key keeps its full form', stripSecretSerial('2') === null);
  check('SECRET_boi_2 matches boi, boi_2 and "boi 2"',
    JSON.stringify(customSecretNames('boi_2')) === JSON.stringify(['boi_2', 'boi 2', 'boi']),
    customSecretNames('boi_2'));
  check('very_vip matches "very vip" (names cannot contain _)',
    customSecretNames('very_vip').includes('very vip'), customSecretNames('very_vip'));
  check('empty key yields no fragments', customSecretNames('').length === 0);
}

console.log('\n3. isEmojiEligible — builtin unicode secrets');
{
  check('😎 unlocked by "boi"', isEmojiEligible('boiFan', '😎') === true);
  check('😎 locked for "Alice"', isEmojiEligible('Alice', '😎') === false);
  check('🍑 unlocked by "kimbo"', isEmojiEligible('kimbo42', '🍑') === true);
  check('🍑 unlocked by "fatpussy" (shares the fragment)', isEmojiEligible('fatpussy', '🍑') === true);
  check('🍑 locked for "peachfan"', isEmojiEligible('peachfan', '🍑') === false);
  check('🐀 unlocked by "agwitch"', isEmojiEligible('agwitch', '🐀') === true);
  check('💀 unlocked by "duke"', isEmojiEligible('duke of al', '💀') === true);
  check('💀 locked for "Alice"', isEmojiEligible('Alice', '💀') === false);
}

console.log('\n4. isEmojiEligible — custom secrets (map-driven)');
{
  check('regular custom is open to everyone', isEmojiEligible('Alice', 'cool', MAP) === true);
  check('boi.png gated like the builtin', isEmojiEligible('boiFan', 'boi', MAP) === true);
  check('boi.png locked for Alice', isEmojiEligible('Alice', 'boi', MAP) === false);
  check('SECRET_vip eligible for "vip Alice"', isEmojiEligible('vip Alice', 'secret_vip', MAP) === true);
  check('SECRET_vip locked for "Alice"', isEmojiEligible('Alice', 'secret_vip', MAP) === false);
  check('SECRET_boi_2 eligible for plain "boi" (base)', isEmojiEligible('boiFan', 'secret_boi_2', MAP) === true);
  check('SECRET_boi_2 eligible for "boi_2" (full key)', isEmojiEligible('boi_2', 'secret_boi_2', MAP) === true);
  check('SECRET_boi_2 eligible for "boi 2" (spaced)', isEmojiEligible('boi 2', 'secret_boi_2', MAP) === true);
  check('SECRET_boi_2 locked for "Alice"', isEmojiEligible('Alice', 'secret_boi_2', MAP) === false);
  check('SECRET_very_vip eligible for "very vip"', isEmojiEligible('very vip', 'secret_very_vip', MAP) === true);
  check('SECRET_very_vip locked for "vip only"', isEmojiEligible('vip only', 'secret_very_vip', MAP) === false);
  check('SECRET_2 eligible for "player 2"', isEmojiEligible('player 2', 'secret_2', MAP) === true);
  check('SECRET_2 locked for "Alice"', isEmojiEligible('Alice', 'secret_2', MAP) === false);
  check('regex-hostile key does not throw and stays locked',
    (() => { try { return isEmojiEligible('Alice', 'secret_a(b', MAP) === false; } catch (e) { return false; } })());
  check('unknown emoji defaults to eligible', isEmojiEligible('Alice', '🥶', MAP) === true);
}

console.log('\n5. secrets are cumulative — one name unlocks every option at once');
{
  const name = 'boiFan';
  const options = ['😎', 'boi', 'secret_boi_2'];
  const eligible = options.filter(e => isEmojiEligible(name, e, MAP));
  check(`"${name}" is eligible for all of ${options.join(', ')}`, eligible.length === options.length, eligible);
  const none = options.filter(e => isEmojiEligible('Alice', e, MAP));
  check('"Alice" is eligible for none of them', none.length === 0, none);
}

// Auto-assignment (addPlayer/addAudienceMember) hands out a random eligible
// emoji, which would make the claim assertions order-dependent. Clear whatever
// it picked so every test below starts from a full, untouched pool.
function clearHolders(g) {
  for (const member of [...g.players, ...g.audience]) {
    if (member.emoji) {
      g.availableEmojis.add(member.emoji);
      member.emoji = '';
    }
  }
}

console.log('\n6. GameState.claimEmoji enforces the same rule');
{
  const g = new GameState('TEST', { totalRounds: 1 }, MAP);
  g.addPlayer('P1', 'vip Alice');
  g.addPlayer('P2', 'boiFan');
  g.addPlayer('P3', 'Alice');
  clearHolders(g);

  check('ineligible player cannot claim SECRET_vip', g.claimEmoji('P3', 'secret_vip') === false);
  check('eligible player claims SECRET_vip', g.claimEmoji('P1', 'secret_vip') === true);
  check('ineligible player cannot claim boi.png', g.claimEmoji('P3', 'boi') === false);
  check('eligible player claims boi.png', g.claimEmoji('P2', 'boi') === true);
  check('reclaiming SECRET_boi_2 keeps the seat (cumulative set)',
    g.claimEmoji('P2', 'secret_boi_2') === true && g.players.find(p => p.id === 'P2').emoji === 'secret_boi_2');
  check('previous claim is released back to the pool', g.availableEmojis.has('boi') === true);
  check('regular custom is claimable by anyone', g.claimEmoji('P3', 'cool') === true);
  check('an emoji someone else holds is refused', g.claimEmoji('P1', 'cool') === false);

  const g2 = new GameState('TEST', { totalRounds: 1 }, MAP);
  g2.addAudienceMember('A1', 'boiWatcher');
  clearHolders(g2);
  check('audience member is gated too', g2.claimEmoji('A1', 'secret_vip') === false);
  check('audience member claims their own secret', g2.claimEmoji('A1', 'secret_boi_2') === true);

  let threw = false;
  try { g.claimEmoji('P1', 'secret_a(b'); } catch (e) { threw = true; }
  check('regex-hostile key rejects without throwing', threw === false && g.claimEmoji('P1', 'secret_a(b') === false);

  check('unknown emoji is rejected', g.claimEmoji('P3', 'not-an-emoji') === false);
  check('claims are lobby-only', (() => {
    g.state = 'dub';
    const ok = g.claimEmoji('P3', 'cool');
    g.state = 'lobby';
    return ok === false;
  })());
}

console.log('\n7. join path never hands out an ineligible secret');
{
  const g = new GameState('TEST', { totalRounds: 1 }, MAP);
  const p = g.addPlayer('P1', 'Alice', 'secret_vip');
  check('ineligible preferred emoji is refused', p.emoji !== 'secret_vip', p.emoji);
  const q = g.addPlayer('P2', 'vip Bob', 'secret_vip');
  check('eligible preferred emoji is granted', q.emoji === 'secret_vip', q.emoji);
  const r = g.addPlayer('P3', 'boiFan', '😎');
  check('builtin secret still assignable to its audience', r.emoji === '😎', r.emoji);
}

console.log('\n8. broadcast payload keeps every secret renderable');
{
  const g = new GameState('TEST', { totalRounds: 1 }, MAP);
  g.addPlayer('P1', 'vip Alice');
  const pub = g.toPublic();
  check('customEmojiMap is the full map (others can render claimed secrets)',
    pub.customEmojiMap && Object.keys(pub.customEmojiMap).length === Object.keys(MAP).length);
  check('secret entries carry secretNames for the picker',
    pub.customEmojiMap.secret_vip?.secretNames?.includes('vip') === true);
  check('regular entries carry no secretNames',
    !('secretNames' in (pub.customEmojiMap.cool || {})));
  check('emojiPool lists builtin AND custom secrets together (cumulative)',
    pub.emojiPool.includes('😎') && pub.emojiPool.includes('boi') && pub.emojiPool.includes('secret_boi_2'));
}

console.log('\n9. browser mirror (public/shared/emoji.js) agrees with the server');
{
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'public', 'shared', 'emoji.js'), 'utf8'), ctx);
  check('mirror exposes isEmojiEligible', typeof ctx.isEmojiEligible === 'function');

  const names = ['Alice', 'boiFan', 'boi', 'boi_2', 'boi 2', 'kimbo42', 'fatpussy', 'agwitch',
    'duke of al', 'vip Alice', 'very vip', 'player 2', 'peachfan', 'BOIFAN', 'cool guy'];
  const emojis = ['😎', '🍑', '🦖', '🐀', '🐸', '💀', ...Object.keys(MAP), '🥶', '🥶'];

  let mismatches = [];
  for (const name of names) {
    for (const emoji of emojis) {
      const server = isEmojiEligible(name, emoji, MAP);
      const client = ctx.isEmojiEligible(name, emoji, MAP);
      if (server !== client) mismatches.push({ name, emoji, server, client });
    }
  }
  check(`client/server agree across ${names.length} names x ${emojis.length} emojis`,
    mismatches.length === 0, mismatches.slice(0, 5));
}

console.log(failures === 0 ? '\nAll secret-emoji checks passed.' : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
