/* Smoke test for audience reconnect identity + double-vote protection.
 * Run: node test-audience-reconnect.js
 * Covers GameState.reconnectAudienceMember / clearVote, the invariant that a
 * reconnecting audience member can never hold two ballots in one round, and
 * the reap path that drops a departed member's vote.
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
  const g = new GameState('TEST', { totalRounds: 1, waitForAudienceVotes: true });
  g.addPlayer('P1', 'Alice');
  g.addPlayer('P2', 'Bob');
  g.addAudienceMember('A1', 'Watcher');
  g.startGame([[
    { playerId: 'P1', clipId: 'base:x/1.mp4' },
    { playerId: 'P2', clipId: 'base:x/2.mp4' },
  ]]);
  g.setState(STATES.VOTING);
  return g;
}

console.log('\n1. Reconnect carries the pending vote onto the new socket id');
{
  const g = makeGame();
  g.updateVote('A1', { bestPlayerId: 'P1' });
  g.submitVote('A1');
  check('one vote before reconnect', g.currentRoundData.votes.length === 1);

  const member = g.reconnectAudienceMember('A1', 'A2');
  check('membership moved', member && member.id === 'A2' && member.connected === true);
  check('still exactly one vote', g.currentRoundData.votes.length === 1, g.currentRoundData.votes);
  check('vote re-keyed to new id', g.currentRoundData.votes[0].voterId === 'A2');
  check('target preserved', g.currentRoundData.votes[0].bestPlayerId === 'P1');
  check('voteSubmitted re-keyed', g.currentRoundData.voteSubmitted.has('A2') && !g.currentRoundData.voteSubmitted.has('A1'));
  check('old id gone from audience', !g.audience.some(a => a.id === 'A1'));
}

console.log('\n2. Voting again after a reconnect replaces the ballot (never stacks)');
{
  const g = makeGame();
  g.updateVote('A1', { bestPlayerId: 'P1' });
  g.reconnectAudienceMember('A1', 'A2');
  g.updateVote('A2', { bestPlayerId: 'P2' });

  const votes = g.currentRoundData.votes.filter(v => v.voterId === 'A2' || v.voterId === 'A1');
  check('exactly one ballot for this person', votes.length === 1, votes);
  check('ballot reflects the new choice', votes[0] && votes[0].bestPlayerId === 'P2');

  // This is the real double-vote shape: a stale A1 ballot surviving alongside
  // a fresh A2 one. Assert it directly.
  const doubleCounted = g.currentRoundData.votes.filter(
    v => v.voterId === 'A1' || v.voterId === 'A2'
  ).length;
  check('no stale A1 ballot left behind', doubleCounted === 1, doubleCounted);
}

console.log('\n3. clearVote withdraws a departed member from the round they left in');
{
  const g = makeGame();
  g.updateVote('A1', { bestPlayerId: 'P1' });
  g.submitVote('A1');
  const round = g.currentRoundData;

  // Simulate the game advancing to a new round before the grace timer fires.
  const nextRound = { assignments: [], playbackOrder: [], votes: [], voteSubmitted: new Set(), results: null };
  g.rounds.push(nextRound);

  g.clearVote('A1', round);
  check('ballot removed from the original round', round.votes.length === 0);
  check('voteSubmitted cleared from the original round', !round.voteSubmitted.has('A1'));
  check('unrelated round untouched', nextRound.votes.length === 0);
}

console.log('\n4. clearVote defaulting to currentRoundData still works');
{
  const g = makeGame();
  g.updateVote('A1', { bestPlayerId: 'P1' });
  g.submitVote('A1');
  g.clearVote('A1');
  check('ballot removed', g.currentRoundData.votes.length === 0);
  check('voteSubmitted removed', !g.currentRoundData.voteSubmitted.has('A1'));
  check('membership still present (caller reaps separately)', g.audience.some(a => a.id === 'A1'));
}

console.log('\n5. A member who already voted is still counted as submitted after reconnect');
{
  const g = makeGame();
  g.updateVote('P2', { bestPlayerId: 'P1' });
  g.submitVote('P2');
  g.updateVote('A1', { bestPlayerId: 'P1' });
  g.submitVote('A1');
  g.setAudienceConnected('A1', false);   // drop
  g.reconnectAudienceMember('A1', 'A2');  // come back inside the grace window

  check('their migrated vote still satisfies the round', g.allVotesSubmitted() === false); // P1 hasn't voted
  g.updateVote('P1', { bestPlayerId: 'P2' });
  g.submitVote('P1');
  check('allVotesSubmitted true once P1 votes', g.allVotesSubmitted() === true);

  const results = g.calculateResults();
  check('three voters, three ballots (no phantom 4th)', results.voteDetails.length === 3, results.voteDetails);
  const p1Votes = results.voteDetails.filter(v => v.bestPlayerId === 'P1').length;
  check('P1 credited with exactly 2 best votes (P2 + reconnected A)', p1Votes === 2, p1Votes);
  const audienceBallots = results.voteDetails.filter(v => v.voterId === 'A2' || v.voterId === 'A1');
  check('audience member has exactly one ballot', audienceBallots.length === 1, audienceBallots);
}

console.log('\n6. reconnectAudienceMember no-ops for an unknown id');
{
  const g = makeGame();
  check('returns null for unknown member', g.reconnectAudienceMember('nope', 'X1') === null);
  check('audience list unchanged', g.audience.length === 1);
}

console.log(failures === 0 ? '\nAll audience reconnect checks passed.\n' : `\n${failures} check(s) FAILED.\n`);
process.exit(failures === 0 ? 0 : 1);
