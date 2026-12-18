const assert = require('assert');
const E = require('./engine.js');

const P = n => Array.from({ length: n }, (_, i) => ({ id: 'p' + i, name: 'P' + i }));
const cfg = { V: 100, X: 7, Y: 4 };

// example round from the rulebook
let s = E.createGame(P(3), cfg);
s = E.resolveRound(s, { p0: 30, p1: 45, p2: 20 });
assert.deepStrictEqual(s.players.map(p => p.volume), [70, 55, 80]);
assert.deepStrictEqual(s.players.map(p => p.wins), [0, 1, 0]);
assert.strictEqual(s.history[0].winnerId, 'p1');

// tie for top -> nobody wins, everyone still pays
s = E.resolveRound(s, { p0: 40, p1: 40, p2: 10 });
assert.strictEqual(s.history[1].winnerId, null);
assert.deepStrictEqual(s.players.map(p => p.volume), [30, 15, 70]);

// zero cannot win
let z = E.resolveRound(E.createGame(P(2), cfg), { p0: 0, p1: 0 });
assert.strictEqual(z.history[0].winnerId, null);

// over-bids are clamped to remaining volume; garbage -> 0
let c = E.resolveRound(E.createGame(P(2), cfg), { p0: 999, p1: 'abc' });
assert.strictEqual(c.players[0].volume, 0);
assert.strictEqual(c.history[0].bids.p1, 0);
assert.strictEqual(c.history[0].winnerId, 'p0');

// teaching example: 2 players, 3 rounds, need 2 wins
let t = E.createGame(P(2), { V: 100, X: 3, Y: 2 });
t = E.resolveRound(t, { p0: 70, p1: 20 });
t = E.resolveRound(t, { p0: 30, p1: 31 });
t = E.resolveRound(t, { p0: 0, p1: 31 });
assert.ok(t.over && t.winnerId === 'p1');

// first to Y wins immediately
let w = E.createGame(P(2), { V: 100, X: 5, Y: 1 });
w = E.resolveRound(w, { p0: 5, p1: 1 });
assert.ok(w.over && w.winnerId === 'p0' && !w.draw);

// draw when X rounds pass
let d = E.createGame(P(2), { V: 10, X: 2, Y: 2 });
d = E.resolveRound(d, { p0: 1, p1: 1 });
d = E.resolveRound(d, { p0: 1, p1: 1 });
assert.ok(d.over && d.draw && d.winnerId === null);
assert.throws(() => E.resolveRound(d, {}));

// config validation
assert.ok(E.validateConfig({ V: 100, X: 3, Y: 4 }, 2));
assert.ok(E.validateConfig({ V: 100, X: 3, Y: 2 }, 1));
assert.strictEqual(E.validateConfig({ V: 100, X: 3, Y: 2 }, 2), null);

// bots always bid legally across many random games
for (let g = 0; g < 500; g++) {
  let st = E.createGame(P(4), cfg);
  while (!st.over) {
    const bids = {};
    for (const p of st.players) {
      const b = E.botBid(st, p.id, ['cautious', 'mixed', 'bold'][g % 3]);
      assert.ok(Number.isInteger(b) && b >= 0 && b <= p.volume);
      bids[p.id] = b;
    }
    st = E.resolveRound(st, bids);
  }
}
// tie rule: rerun replays the same round, bids still paid, zero-ties never rerun
{
  const cf = { V: 100, X: 3, Y: 2, tieRule: 'rerun' };
  let r = E.createGame(P(2), cf);
  r = E.resolveRound(r, { p0: 10, p1: 10 });
  assert.strictEqual(r.round, 1); assert.ok(r.history[0].rerun && !r.over);
  assert.deepStrictEqual(r.players.map(p => p.volume), [90, 90]);
  r = E.resolveRound(r, { p0: 0, p1: 0 });
  assert.strictEqual(r.round, 2); assert.ok(!r.history[1].rerun);
  let d2 = E.createGame(P(2), { V: 10, X: 1, Y: 1, tieRule: 'none' });
  d2 = E.resolveRound(d2, { p0: 5, p1: 5 });
  assert.ok(d2.over && d2.draw);
}

// clampBid ignores non-number payloads (e.g. true, arrays, objects from a misbehaving peer)
assert.strictEqual(E.clampBid(true, 50), 0);
assert.strictEqual(E.clampBid([5], 50), 0);
assert.strictEqual(E.clampBid('7', 50), 7);

// bid timer validation
assert.ok(E.validateConfig({ V: 100, X: 3, Y: 2, bidSeconds: -1 }, 2));
assert.ok(E.validateConfig({ V: 100, X: 3, Y: 2, bidSeconds: 601 }, 2));
assert.strictEqual(E.validateConfig({ V: 100, X: 3, Y: 2, bidSeconds: 30 }, 2), null);
assert.strictEqual(E.createGame(P(2), { V: 100, X: 3, Y: 2, bidSeconds: 30 }).config.bidSeconds, 30);

// bots: never bid more than the richest opponent + 1
{
  let g = E.createGame(P(3), cfg);
  g.players[1].volume = 10; g.players[2].volume = 4;
  for (let i = 0; i < 200; i++) assert.ok(E.botBid(g, 'p0', 'bold') <= 11);
}
// bots: in the final round, needing one win, they spend what it takes
{
  let g = E.createGame(P(2), { V: 100, X: 3, Y: 2 });
  g.round = 3; g.players[0].wins = 1; g.players[0].volume = 50; g.players[1].volume = 30;
  for (const st of ['cautious', 'mixed', 'bold']) assert.strictEqual(E.botBid(g, 'p0', st), 31);
}
// bots: hopeless and nobody else can win either -> keep volume
{
  let g = E.createGame(P(2), { V: 100, X: 3, Y: 3 });
  g.round = 2; g.players[0].wins = 0; g.players[1].wins = 0;
  for (let i = 0; i < 50; i++) assert.strictEqual(E.botBid(g, 'p0', 'bold'), 0);
}
// bots: must win every remaining round -> never gamble on a zero bid
{
  let g = E.createGame(P(2), { V: 100, X: 4, Y: 2 });
  g.round = 3; // 2 rounds left, 2 wins needed
  for (let i = 0; i < 100; i++) assert.ok(E.botBid(g, 'p0', 'cautious') > 0);
}

// commitment text binds turn, player and bid
assert.notStrictEqual(E.commitText(1, 'p0', 5, 'abc'), E.commitText(2, 'p0', 5, 'abc'));
assert.notStrictEqual(E.commitText(1, 'p0', 5, 'abc'), E.commitText(1, 'p1', 5, 'abc'));

// sha256 matches Node's implementation
{
  const crypto = require('crypto');
  const samples = ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(1000), 'héllo ✓'];
  for (let i = 0; i < 200; i++) samples.push(crypto.randomBytes(1 + (i % 130)).toString('base64'));
  for (const m of samples) assert.strictEqual(E.sha256(m), crypto.createHash('sha256').update(m).digest('hex'));
}

console.log('engine tests passed');
