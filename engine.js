/* OUTBID rules engine — pure logic, no DOM, no networking. Works in browser and Node. */
(function (root) {
  'use strict';

  function validateConfig(cfg, playerCount) {
    const V = Number(cfg.V), X = Number(cfg.X), Y = Number(cfg.Y);
    if (!Number.isInteger(V) || V < 1 || V > 10000) return 'Starting volume must be a whole number from 1 to 10000.';
    if (!Number.isInteger(X) || X < 1 || X > 50) return 'Maximum rounds must be from 1 to 50.';
    if (!Number.isInteger(Y) || Y < 1 || Y > X) return 'Target wins must be between 1 and the maximum rounds.';
    const T = cfg.bidSeconds == null ? 0 : Number(cfg.bidSeconds);
    if (!Number.isInteger(T) || T < 0 || T > 600) return 'Bid timer must be from 0 (off) to 600 seconds.';
    if (playerCount != null && playerCount < 2) return 'You need at least 2 players.';
    return null;
  }

  function createGame(players, cfg) {
    const err = validateConfig(cfg, players.length);
    if (err) throw new Error(err);
    return {
      config: { V: +cfg.V, X: +cfg.X, Y: +cfg.Y, tieRule: cfg.tieRule === 'rerun' ? 'rerun' : 'none', bidSeconds: +(cfg.bidSeconds || 0) },
      players: players.map(p => ({ id: p.id, name: p.name, volume: +cfg.V, wins: 0 })),
      round: 1,
      history: [],      // [{round, bids:{id:n}, winnerId|null, volumes:{id:n} (after)}]
      over: false,
      winnerId: null,   // overall winner
      draw: false
    };
  }

  function clampBid(raw, volume) {
    if (typeof raw !== 'number' && typeof raw !== 'string') return 0;
    let n = Math.floor(Number(raw));
    if (!Number.isFinite(n) || n < 0) n = 0;
    return Math.min(n, volume);
  }

  /** The highest bid above zero wins, but only if nobody matched it: any tie for the top → no winner. */
  function roundWinner(bids) {
    const entries = Object.entries(bids);
    let max = 0;
    for (const [, b] of entries) if (b > max) max = b;
    if (max <= 0) return null;
    const top = entries.filter(([, b]) => b === max);
    return top.length === 1 ? top[0][0] : null;
  }

  /** Resolve a round. `rawBids` is {playerId: amount}; missing/invalid bids become 0. Returns new state. */
  function resolveRound(state, rawBids) {
    if (state.over) throw new Error('Game is over');
    const s = JSON.parse(JSON.stringify(state));
    const bids = {};
    for (const p of s.players) bids[p.id] = clampBid(rawBids[p.id], p.volume);
    const winnerId = roundWinner(bids);
    for (const p of s.players) {
      p.volume -= bids[p.id];
      if (p.id === winnerId) p.wins += 1;
    }
    const volumes = {}, wins = {};
    for (const p of s.players) { volumes[p.id] = p.volume; wins[p.id] = p.wins; }
    // Tie rule 'rerun': a tied top bid (above zero) replays the same round. Bids are still paid, so volume
    // keeps draining and the stalemate always ends (all-zero bids are never a rerun).
    const topBid = Math.max(0, ...Object.values(bids));
    const rerun = s.config.tieRule === 'rerun' && winnerId === null && topBid > 0;
    s.history.push({ round: s.round, bids, winnerId, volumes, wins, rerun });

    const champ = s.players.find(p => p.wins >= s.config.Y);
    if (champ) { s.over = true; s.winnerId = champ.id; }
    else if (rerun) { /* same round number again */ }
    else if (s.round >= s.config.X) { s.over = true; s.draw = true; }
    else s.round += 1;
    return s;
  }

  /** Per-player teaching stats after (or during) a game. */
  function analyse(state) {
    const out = {};
    for (const p of state.players) out[p.id] = { spent: 0, wonRounds: 0, wastedOnWins: 0, spentOnLosses: 0, leftover: p.volume };
    for (const h of state.history) {
      const sorted = Object.values(h.bids).sort((a, b) => b - a);
      for (const p of state.players) {
        const b = h.bids[p.id];
        const o = out[p.id];
        o.spent += b;
        if (h.winnerId === p.id) {
          o.wonRounds++;
          const second = sorted[1] || 0;
          o.wastedOnWins += Math.max(0, b - (second + 1)); // paid more than the minimum needed to win
        } else {
          o.spentOnLosses += b; // sunk volume that bought nothing
        }
      }
    }
    return out;
  }

  /**
   * Bot strategy. Uses only public information (opponents' volume can always be rebuilt from the revealed bids):
   * - never bids more than the richest opponent + 1, since that already guarantees the round;
   * - if it can no longer reach Y wins, it keeps its volume unless an opponent can still win, then plays spoiler;
   * - if it must win every remaining round, it stops gambling on zero bids, and in the final round it spends what it takes;
   * - otherwise it spreads its budget over the rounds still needed, with randomised (mixed) bids.
   * `rnd` is injectable for tests.
   */
  function botBid(state, id, style, rnd = Math.random) {
    const me = state.players.find(p => p.id === id);
    if (!me || me.volume <= 0) return 0;
    const { X, Y } = state.config;
    const roundsLeft = Math.max(1, X - state.round + 1);
    const needed = Math.max(1, Y - me.wins);
    const opps = state.players.filter(p => p.id !== id);
    const maxOpp = opps.reduce((m, p) => Math.max(m, p.volume), 0);
    const cap = Math.min(me.volume, maxOpp + 1);
    const r = rnd();

    if (needed > roundsLeft) {
      const threat = opps.some(p => p.volume > 0 && p.wins + roundsLeft >= Y);
      if (!threat) return 0;
      return clampBid(Math.round(r < 0.4 ? 0 : (me.volume / roundsLeft) * (0.5 + r)), cap);
    }
    if (needed === roundsLeft) {
      if (roundsLeft === 1) return clampBid(cap, me.volume);
      return clampBid(Math.ceil((me.volume / needed) * (0.85 + r * 0.3)), cap);
    }
    const fair = me.volume / Math.max(needed, Math.min(roundsLeft, needed + 1));
    let bid;
    if (style === 'cautious') {
      bid = r < 0.45 ? 0 : fair * (0.3 + r * 0.7);
    } else if (style === 'bold') {
      bid = r < 0.15 ? 0 : fair * (0.8 + r * 0.9);
    } else { // mixed
      bid = r < 0.25 ? 0 : fair * (0.4 + r * 1.1);
    }
    return clampBid(Math.round(bid), cap);
  }

  /** SHA-256 of a string, as lowercase hex. Synchronous and dependency-free, so it also works outside secure contexts. */
  const SHA_H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const SHA_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  function sha256(str) {
    const msg = new TextEncoder().encode(String(str));
    const bitLen = msg.length * 8;
    const total = ((msg.length + 9 + 63) >> 6) << 6;
    const buf = new Uint8Array(total);
    buf.set(msg); buf[msg.length] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(total - 8, Math.floor(bitLen / 0x100000000)); dv.setUint32(total - 4, bitLen >>> 0);
    const H = SHA_H.slice(), W = new Uint32Array(64);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    for (let off = 0; off < total; off += 64) {
      for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
        const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
        W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let i = 0; i < 64; i++) {
        const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA_K[i] + W[i]) >>> 0;
        const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    return H.map(x => x.toString(16).padStart(8, '0')).join('');
  }

  /** Text a player hashes to seal a bid: binds the bid to this turn and player so it can't be replayed. */
  function commitText(turn, id, amount, salt) { return ['outbid', turn, id, amount, salt].join('|'); }

  const api = { validateConfig, createGame, clampBid, roundWinner, resolveRound, analyse, botBid, commitText, sha256 };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.OutbidEngine = api;
})(typeof self !== 'undefined' ? self : this);
