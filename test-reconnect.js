/* Smoke test for uuid-gated seat adoption + player identity rebinding.
 * Run: node test-reconnect.js
 * Covers GameState.findAdoptableMember (the adoption contract join-game /
 * join-audience rely on) and GameState.reconnectPlayer invariants (assignments,
 * playbackOrder, votes, voteSubmitted, playerEmojiTotals all move with the
 * membership), plus the toPublic() guarantee that playerUuid never broadcasts.
 */

const { GameState, STATES } = require('./game/GameState');

let failures = 0;
function check(label, cond, extra) {
  if (cond) {
    console.log(`  PASS  ${label}`);
  } else {
    failures++;
    console.log(`  FAIL  ${label}${extra !== undefined ? ` -> ${JSON.stringify(extra)}` : ''}`);
  }
}

function makeGame() {
  const g = new GameState('TEST', { totalRounds: 1 });
  g.addPlayer('P1', 'Alice');
  g.addPlayer('P2', 'Bob');
  g.addAudienceMember('A1', 'Watcher');
  g.startGame([[
    { playerId: 'P1', clipId: 'base:x/1.mp4' },
    { playerId: 'P2', clipId: 'base:x/2.mp4' },
  ]]);
  return g;
}

function uuidOf(g, id) {
  return g.players.find(p => p.id === id).playerUuid;
}

console.log('\n1. Disconnected owner adopts their own seat with the secret uuid');
{
  const g = makeGame();
  const uuid = uuidOf(g, 'P1');
  g.setConnected('P1', false);

  const owner = g.findAdoptableMember('Alice', uuid);
  check('found by exact name', owner && owner.id === 'P1');
  check('found case/whitespace-insensitively', !!g.findAdoptableMember('  aLiCe ', uuid));
  check('uuid survives on the membership', owner && owner.playerUuid === uuid);
}

console.log('\n2. Wrong or missing uuid can never take the seat');
{
  const g = makeGame();
  g.setConnected('P1', false);

  check('wrong uuid rejected', g.findAdoptableMember('Alice', 'not-the-uuid') === null);
  check('missing uuid rejected', g.findAdoptableMember('Alice', undefined) === null);
  check('empty uuid rejected', g.findAdoptableMember('Alice', '') === null);
}

console.log('\n3. A connected owner is never adoptable (name stays taken)');
{
  const g = makeGame();
  const uuid = uuidOf(g, 'P1');
  check('connected seat not adoptable', g.findAdoptableMember('Alice', uuid) === null);
}

console.log('\n4. A kicked uuid can never adopt, even while disconnected');
{
  const g = makeGame();
  const uuid = uuidOf(g, 'P1');
  g.setConnected('P1', false);
  g.addKickedPlayer(uuid, 'Alice');

  check('kicked player uuid rejected', g.findAdoptableMember('Alice', uuid) === null);

  const g2 = makeGame();
  const aUuid = g2.audience.find(a => a.id === 'A1').playerUuid;
  g2.setAudienceConnected('A1', false);
  g2.addKickedPlayer(aUuid, 'Watcher');
  check('kicked audience uuid rejected', g2.findAdoptableMember('Watcher', aUuid, { audience: true }) === null);
}

console.log('\n5. Audience variant looks in the audience list only (and vice versa)');
{
  const g = makeGame();
  const pUuid = uuidOf(g, 'P1');
  const aUuid = g.audience.find(a => a.id === 'A1').playerUuid;

  check('audience query skips a same-named player', g.findAdoptableMember('Alice', pUuid, { audience: true }) === null);
  check('player query skips a same-named audience member', g.findAdoptableMember('Watcher', aUuid) === null);

  g.setAudienceConnected('A1', false);
  check('audience owner found with audience flag', !!g.findAdoptableMember('Watcher', aUuid, { audience: true }));
}

console.log('\n6. reconnectPlayer moves every id-keyed record with the membership');
{
  const g = makeGame();
  g.setState(STATES.VOTING);
  g.updateVote('P1', { bestPlayerId: 'P2' });
  g.submitVote('P1');
  g.playerEmojiTotals = { P1: 5, P2: 2 };
  g.setConnected('P1', false);

  const ok = g.reconnectPlayer('P1', 'P9');
  check('rebind succeeded', ok === true);
  const p = g.players.find(x => x.id === 'P9');
  check('membership moved + connected', p && p.connected === true);
  check('old id gone', !g.players.some(x => x.id === 'P1'));

  const round = g.currentRoundData;
  check('assignment re-keyed', round.assignments.some(a => a.playerId === 'P9') && !round.assignments.some(a => a.playerId === 'P1'));
  check('playbackOrder re-keyed', round.playbackOrder.includes('P9') && !round.playbackOrder.includes('P1'));
  check('voteSubmitted re-keyed', round.voteSubmitted.has('P9') && !round.voteSubmitted.has('P1'));
  check('vote re-keyed to new voter id', round.votes.some(v => v.voterId === 'P9'), round.votes);

  // Second vote under the NEW id must replace, not stack (double-count guard).
  g.updateVote('P9', { bestPlayerId: 'P2' });
  check('re-vote replaces instead of stacking', round.votes.filter(v => v.voterId === 'P9' || v.voterId === 'P1').length === 1, round.votes);

  check('playerEmojiTotals moved', g.playerEmojiTotals.P9 === 5 && !('P1' in g.playerEmojiTotals));
  check('uuid unchanged across rebind', p.playerUuid === uuidOf(g, 'P9'));
}

console.log('\n7. Vote migration also re-keys a vote cast AT the moved player');
{
  const g = makeGame();
  g.setState(STATES.VOTING);
  g.updateVote('P2', { bestPlayerId: 'P1' });
  g.reconnectPlayer('P1', 'P9');
  const votes = g.currentRoundData.votes;
  check('bestPlayerId follows the player', votes.length === 1 && votes[0].bestPlayerId === 'P9', votes);
}

console.log('\n8. Adoption end-to-end: lost token, same browser rejoins');
{
  const g = makeGame();
  const uuid = uuidOf(g, 'P1');
  g.setConnected('P1', false);                 // grace-period disconnect

  const adopt = g.findAdoptableMember('Alice', uuid);
  check('seat found without any token', !!adopt);
  g.reconnectPlayer(adopt.id, 'S1');            // new socket id

  check('now connected under new id', g.players.some(p => p.id === 'S1' && p.connected));
  check('adoptable again rejected while connected', g.findAdoptableMember('Alice', uuid) === null);
  check('uuid stable so a future adoption still matches', uuidOf(g, 'S1') === uuid);
}

console.log('\n9. toPublic() never broadcasts playerUuid (players or audience)');
{
  const g = makeGame();
  const pub = g.toPublic();
  const playerLeak = pub.players.filter(p => 'playerUuid' in p);
  const audienceLeak = pub.audience.filter(a => 'playerUuid' in a);
  check('players strip playerUuid', playerLeak.length === 0, playerLeak);
  check('audience strip playerUuid', audienceLeak.length === 0, audienceLeak);
  check('internal uuids still present for adoption', !!uuidOf(g, 'P1') && !!g.audience[0].playerUuid);
}

console.log(failures === 0 ? '\nAll reconnect/adoption checks passed.\n' : `\n${failures} check(s) FAILED.\n`);
process.exit(failures === 0 ? 0 : 1);
