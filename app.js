/* OUTBID — UI + peer-to-peer networking (host-authoritative over WebRTC via PeerJS).
 *
 * Sealed bids: every bid travels as a SHA-256 commitment first. The host only learns the amounts once every
 * player has locked in, and every player checks the revealed bids (host's and bots' included) against the
 * commitments they saw earlier. So the host can't peek at bids or change its own after seeing the others.
 */
(function () {
  'use strict';
  const E = window.OutbidEngine;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const COLORS = ['#d64545', '#3b82c4', '#e0a526', '#8e5bd0', '#ee7f2d', '#1fb5b5', '#e056a0', '#e9e9e9'];
  const BOT_NAMES = ['Nash', 'Blotto', 'Vickrey', 'Selten', 'Schelling', 'Axelrod', 'Pareto', 'Kahneman'];
  const BOT_STYLES = ['mixed', 'cautious', 'bold'];
  const MAX_PLAYERS = 8;
  const NAME_MAX = 14;
  const REVEAL_MS = 6000;        // pause on the result before the next round
  const OPEN_WAIT_MS = 10000;    // how long the host waits for sealed bids to be opened
  const JOIN_TIMEOUT_MS = 12000;
  const REJOIN_ATTEMPTS = 8;      // ~40s of retries: long enough for a host to refresh and restore the room
  const HOST_GRACE_MS = 20000;   // after the host restores a room, how long to wait for players to reconnect
  const HOST_SAVE_MAX_AGE_MS = 30 * 60 * 1000;
  const HOST_KEY = 'outbid-host';
  const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const PREFIX = 'outbid-';
  const SEAT_KEY = 'outbid-seat';
  // Bump on any change to rules or the host/client messages, so mismatched players are told to refresh.
  const VERSION = '2026-12-18.2';
  const REFRESH_MSG = 'Game version mismatch. Refresh the page (Ctrl+Shift+R) and try again.';

  // `session` increments on every join/leave so stale network callbacks from an earlier attempt do nothing.
  const S = { role: null, myId: null, snap: null, code: '', online: false, peer: null, hostConn: null, countdownEnd: 0, bidEnd: 0, session: 0, joinTimer: null };
  let host = null; // only populated on the host
  let ui = freshUi();
  function freshUi() { return { bidSig: '', myBid: 0, myLocked: null, sentTurn: -1, timer: null, pending: null, opened: -1, seen: {}, verified: -1, overDismissed: false }; }

  /* ---------- tiny helpers ---------- */
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') el.className = v;
      else if (k === 'style') el.style.cssText = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(kid));
    return el;
  }
  function toast(msg, ms = 3000) {
    const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), ms);
  }
  function show(name) {
    for (const s of ['home', 'lobby', 'game']) $('#screen-' + s).classList.toggle('hidden', s !== name);
    $('#btn-leave').classList.toggle('hidden', name === 'home');
  }
  const myName = () => ($('#in-name').value.trim() || localStorage.getItem('outbid-name') || 'Player').slice(0, NAME_MAX);
  const rememberName = () => { try { localStorage.setItem('outbid-name', $('#in-name').value.trim()); } catch (e) {} };
  const fmt = n => String(n);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  function randomHex(bytes) {
    const a = new Uint8Array(bytes); crypto.getRandomValues(a);
    return [...a].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  const isHash = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
  function seal(turn, id, amount) {
    const salt = randomHex(16);
    return { amount, salt, hash: E.sha256(E.commitText(turn, id, amount, salt)) };
  }
  // The seat lives in sessionStorage: it survives a refresh of this tab, but two tabs in one browser stay two players.
  function loadSeat() { try { return JSON.parse(sessionStorage.getItem(SEAT_KEY)) || null; } catch (e) { return null; } }
  function saveSeat(seat) { try { if (seat) sessionStorage.setItem(SEAT_KEY, JSON.stringify(seat)); else sessionStorage.removeItem(SEAT_KEY); } catch (e) {} }

  /* ---------- HOST ---------- */
  function newHost() {
    return {
      phase: 'lobby', hideVolume: false, config: { V: 100, X: 7, Y: 4, bidSeconds: 0 }, players: [], game: null,
      commits: {}, reveals: {}, last: null, nextAt: 0, bidDeadline: 0, token: 0, seq: 0,
      nextTimer: null, bidTimer: null, openTimer: null, graceTimer: null, graceUntil: 0, conns: {}
    };
  }
  /** A player who isn't connected and isn't expected back soon: their bid counts as 0 and nobody waits for them. */
  const away = p => !p.connected && Date.now() >= host.graceUntil;

  /* The host keeps the whole room in sessionStorage, so a refresh of the host's tab restores it. */
  const SAVED_FIELDS = ['phase', 'hideVolume', 'config', 'players', 'game', 'commits', 'reveals', 'last', 'nextAt', 'bidDeadline', 'seq'];
  function saveHost() {
    if (!host) return;
    const data = { v: VERSION, savedAt: Date.now(), code: S.code, online: S.online };
    for (const k of SAVED_FIELDS) data[k] = host[k];
    try { sessionStorage.setItem(HOST_KEY, JSON.stringify(data)); } catch (e) {}
  }
  function loadHostSave() {
    try {
      const d = JSON.parse(sessionStorage.getItem(HOST_KEY));
      return d && d.v === VERSION && Date.now() - d.savedAt < HOST_SAVE_MAX_AGE_MS ? d : null;
    } catch (e) { return null; }
  }
  function clearHostSave() { try { sessionStorage.removeItem(HOST_KEY); } catch (e) {} }
  const turnNo = () => host.game ? host.game.history.length : 0;
  function freeColor() { return COLORS.find(c => !host.players.some(p => p.color === c)) || COLORS[0]; }
  function uniqueName(raw) {
    const base = (String(raw || '').trim() || 'Player').slice(0, NAME_MAX);
    const taken = new Set(host.players.map(p => p.name.toLowerCase()));
    if (!taken.has(base.toLowerCase())) return base;
    for (let n = 2; ; n++) {
      const suffix = ' ' + n, name = base.slice(0, NAME_MAX - suffix.length) + suffix;
      if (!taken.has(name.toLowerCase())) return name;
    }
  }
  function addPlayer(p) {
    const player = Object.assign({ color: freeColor(), bot: false, connected: true }, p);
    host.players.push(player);
    return player;
  }
  function addBot() {
    if (host.players.length >= MAX_PLAYERS) return toast('Room is full');
    const used = new Set(host.players.map(p => p.name));
    const name = BOT_NAMES.find(n => !used.has(n)) || uniqueName('Bot');
    addPlayer({ id: 'b' + (++host.seq), name, bot: true, style: BOT_STYLES[host.seq % 3] });
    hostBroadcast();
  }
  function removePlayer(id) {
    if (!host || host.phase !== 'lobby' || id === 'h') return;
    const conn = host.conns[id];
    if (conn) {
      conn._pid = null; delete host.conns[id];
      try { conn.send({ t: 'kicked' }); } catch (e) {}
      setTimeout(() => { try { conn.close(); } catch (e) {} }, 300);
    }
    host.players = host.players.filter(p => p.id !== id);
    hostBroadcast();
  }
  /** Per-viewer snapshot. With hideVolume on, other players' remaining volume is withheld until the game ends. */
  function snapshot(viewerId) {
    const g = host.game;
    const hide = host.hideVolume && g && !g.over;
    return {
      phase: host.phase, code: S.code, online: S.online, hideVolume: host.hideVolume,
      config: g ? g.config : host.config,
      players: host.players.map(p => {
        const gp = g && g.players.find(x => x.id === p.id);
        const vol = gp ? gp.volume : host.config.V;
        return { id: p.id, name: p.name, color: p.color, bot: p.bot, connected: p.connected, volume: hide && p.id !== viewerId ? null : vol, wins: gp ? gp.wins : 0 };
      }),
      round: g ? g.round : 0,
      turn: turnNo(),
      locked: Object.keys(host.commits),
      commits: Object.assign({}, host.commits),
      opened: host.phase === 'opening' ? Object.keys(host.reveals) : [],
      last: host.last,
      history: g ? g.history.map(({ round, bids, winnerId, rerun }) => ({ round, bids, winnerId, rerun })) : [],
      over: g ? g.over : false, winnerId: g ? g.winnerId : null, draw: g ? g.draw : false,
      analysis: g && g.over ? E.analyse(g) : null,
      nextIn: host.phase === 'reveal' ? Math.max(0, host.nextAt - Date.now()) : 0,
      bidIn: host.phase === 'bidding' && host.bidDeadline ? Math.max(0, host.bidDeadline - Date.now()) : 0
    };
  }
  function hostBroadcast() {
    for (const c of Object.values(host.conns)) if (c.open && c._pid) c.send({ t: 'snap', snap: snapshot(c._pid) });
    applySnap(snapshot('h'));
    saveHost();
  }
  function clearHostTimers() { clearTimeout(host.nextTimer); clearTimeout(host.bidTimer); clearTimeout(host.openTimer); }
  function hostStart() {
    const cfg = readConfig();
    const err = E.validateConfig(cfg, host.players.length);
    $('#cfg-err').textContent = err || '';
    if (err) return;
    host.config = cfg;
    host.game = E.createGame(host.players, cfg);
    host.last = null;
    beginBidding();
  }
  function beginBidding() {
    clearHostTimers();
    host.phase = 'bidding'; host.commits = {}; host.reveals = {}; host.token++;
    const secs = host.game.config.bidSeconds;
    host.bidDeadline = secs ? Date.now() + secs * 1000 : 0;
    armBidding();
    hostBroadcast();
  }
  /** Start the bots thinking and the bid timer for the current turn (also used when a room is restored). */
  function armBidding() {
    const token = host.token, turn = turnNo();
    for (const p of host.players.filter(p => p.bot && host.commits[p.id] === undefined)) {
      setTimeout(() => {
        if (host && host.phase === 'bidding' && host.token === token) {
          const s = seal(turn, p.id, E.botBid(host.game, p.id, p.style));
          host.commits[p.id] = s.hash; host.reveals[p.id] = { amount: s.amount, salt: s.salt };
          hostBroadcast(); checkAllLocked();
        }
      }, 800 + Math.random() * 2200);
    }
    if (host.bidDeadline) host.bidTimer = setTimeout(() => { if (host && host.phase === 'bidding' && host.token === token) startOpening(); }, Math.max(0, host.bidDeadline - Date.now()));
  }
  /** A player (or the host itself) seals a bid. Bots and the host also hand over the opening right away. */
  function hostOnCommit(id, turn, hash, opening) {
    if (!host || host.phase !== 'bidding' || turn !== turnNo() || !isHash(hash) || host.commits[id] !== undefined) return;
    if (!host.game.players.some(p => p.id === id)) return;
    host.commits[id] = hash;
    if (opening) host.reveals[id] = opening;
    hostBroadcast(); checkAllLocked();
  }
  function checkAllLocked() {
    if (host.phase !== 'bidding') return;
    if (host.players.every(p => away(p) || host.commits[p.id] !== undefined)) startOpening();
  }
  /** Everyone is locked in (or time ran out): ask players to open their sealed bids. */
  function startOpening() {
    clearTimeout(host.bidTimer);
    host.phase = 'opening'; host.bidDeadline = 0;
    const token = host.token;
    armOpening(token);
    hostBroadcast(); checkAllOpened();
  }
  function armOpening(token) {
    const wait = OPEN_WAIT_MS + Math.max(0, host.graceUntil - Date.now());
    host.openTimer = setTimeout(() => { if (host && host.phase === 'opening' && host.token === token) reveal(); }, wait);
  }
  function hostOnOpen(id, turn, amount, salt) {
    if (!host || host.phase !== 'opening' || turn !== turnNo() || host.reveals[id] || typeof salt !== 'string') return;
    const hash = host.commits[id];
    if (!hash || E.sha256(E.commitText(turn, id, amount, salt)) !== hash) return; // doesn't match the seal: counts as 0
    host.reveals[id] = { amount, salt };
    hostBroadcast(); checkAllOpened();
  }
  function checkAllOpened() {
    if (host.phase !== 'opening') return;
    const waiting = Object.keys(host.commits).some(id => { const p = host.players.find(x => x.id === id); return !host.reveals[id] && p && !away(p); });
    if (!waiting) reveal();
  }
  function reveal() {
    clearHostTimers();
    const bids = {};
    for (const [id, r] of Object.entries(host.reveals)) bids[id] = r.amount;
    const turn = turnNo();
    host.game = E.resolveRound(host.game, bids);
    const hr = host.game.history[host.game.history.length - 1];
    host.last = { round: hr.round, bids: hr.bids, winnerId: hr.winnerId, rerun: hr.rerun, turn, commits: host.commits, openings: host.reveals };
    host.commits = {}; host.reveals = {};
    if (host.game.over) { host.phase = 'over'; }
    else {
      host.phase = 'reveal'; host.nextAt = Date.now() + REVEAL_MS;
      host.nextTimer = setTimeout(hostNext, REVEAL_MS);
    }
    hostBroadcast();
  }
  function hostNext() {
    if (!host || host.phase !== 'reveal') return;
    beginBidding();
  }
  function hostRematch() {
    clearHostTimers();
    host.players = host.players.filter(p => p.connected);
    host.game = null; host.last = null; host.commits = {}; host.reveals = {}; host.phase = 'lobby'; host.token++;
    hostBroadcast();
  }
  function readConfig() {
    return { V: +$('#cfg-V').value, X: +$('#cfg-X').value, Y: +$('#cfg-Y').value, bidSeconds: +$('#cfg-T').value, tieRule: $('#cfg-tie').checked ? 'rerun' : 'none' };
  }

  function hostAccept(conn) {
    const refuse = reason => { conn.send({ t: 'reject', reason }); setTimeout(() => conn.close(), 300); };
    conn.on('data', m => {
      if (!host || !m || typeof m !== 'object') return;
      if (m.t === 'join') {
        if (conn._pid) return; // one seat per connection
        if (m.v !== VERSION) return refuse(REFRESH_MSG);
        const seat = m.seat && typeof m.seat === 'object' ? m.seat : null;
        const back = seat && host.players.find(p => !p.bot && p.id === seat.id && p.secret && p.secret === seat.secret);
        if (back) { // a dropped player taking their seat back
          const old = host.conns[back.id];
          if (old && old !== conn) { old._pid = null; try { old.close(); } catch (e) {} }
          conn._pid = back.id; host.conns[back.id] = conn; back.connected = true;
          conn.send({ t: 'welcome', id: back.id, secret: back.secret, v: VERSION });
          hostBroadcast();
          return;
        }
        if (host.phase !== 'lobby') return refuse('Game already in progress.');
        if (host.players.length >= MAX_PLAYERS) return refuse('Room is full.');
        const id = 'c' + (++host.seq), secret = randomHex(16);
        conn._pid = id; host.conns[id] = conn;
        addPlayer({ id, secret, name: uniqueName(m.name) });
        conn.send({ t: 'welcome', id, secret, v: VERSION });
        hostBroadcast();
      } else if (m.t === 'commit' && conn._pid) {
        hostOnCommit(conn._pid, m.turn, m.hash, null);
      } else if (m.t === 'open' && conn._pid) {
        hostOnOpen(conn._pid, m.turn, m.amount, m.salt);
      }
    });
    const gone = () => {
      const id = conn._pid; if (!id || !host) return;
      conn._pid = null; delete host.conns[id];
      if (host.phase === 'lobby') host.players = host.players.filter(p => p.id !== id);
      else { const p = host.players.find(p => p.id === id); if (p) p.connected = false; }
      hostBroadcast();
      if (host.phase === 'bidding') checkAllLocked();
      else if (host.phase === 'opening') checkAllOpened();
    };
    conn.on('close', gone); conn.on('error', gone);
  }

  function createRoom(online) {
    rememberName();
    S.session++;
    host = newHost(); S.role = 'host'; S.online = online; S.myId = 'h';
    addPlayer({ id: 'h', name: myName() });
    if (!online) { S.code = ''; addBot(); addBot(); setRoomUrl('', true); show('lobby'); hostBroadcast(); return; }
    if (!window.Peer) { leave(); return toast('Could not load the networking library (are you online?)'); }
    const newCode = () => Array.from({ length: 5 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
    // A taken code just means picking another one.
    openHostPeer(newCode, attempt => attempt < 5, code => { S.code = code; setRoomUrl(code); show('lobby'); hostBroadcast(); });
  }
  /** Register the room code with the broker. `pick(attempt)` gives the code to try; `again(attempt)` says whether a taken code is retried. */
  function openHostPeer(pick, again, onOpen, delay = 0) {
    const session = S.session;
    const tryOpen = attempt => {
      const code = pick(attempt);
      const peer = new Peer(PREFIX + code);
      peer.on('open', () => {
        if (S.session !== session) return peer.destroy();
        S.peer = peer; onOpen(code);
      });
      peer.on('connection', hostAccept);
      peer.on('error', err => {
        if (S.session !== session) return;
        if (err.type === 'unavailable-id' && !S.peer && again(attempt)) { peer.destroy(); return setTimeout(() => { if (S.session === session) tryOpen(attempt + 1); }, delay); }
        toast('Network error: ' + (err.type || err.message), 4000);
        if (!S.peer) leave();
      });
      peer.on('disconnected', () => { if (S.session === session) try { peer.reconnect(); } catch (e) {} });
    };
    tryOpen(0);
  }
  /** Bring a room back after the host's tab was refreshed. Players reconnect to the same code and retake their seats. */
  function resumeHost(saved) {
    S.session++;
    host = newHost();
    for (const k of SAVED_FIELDS) if (saved[k] !== undefined) host[k] = saved[k];
    for (const p of host.players) if (!p.bot && p.id !== 'h') p.connected = false;
    S.role = 'host'; S.online = !!saved.online; S.myId = 'h'; S.code = saved.online ? saved.code : '';
    host.graceUntil = Date.now() + HOST_GRACE_MS;
    if (host.reveals.h) { ui.myLocked = host.reveals.h.amount; ui.sentTurn = turnNo(); }
    // Restart whatever was running, giving reconnecting players time to come back first.
    host.token++;
    const token = host.token;
    if (host.phase === 'bidding') {
      if (host.bidDeadline) host.bidDeadline = Math.max(host.bidDeadline, host.graceUntil);
      armBidding();
    } else if (host.phase === 'opening') armOpening(token);
    else if (host.phase === 'reveal') { host.nextAt = Math.max(host.nextAt, Date.now() + 3000); host.nextTimer = setTimeout(hostNext, host.nextAt - Date.now()); }
    const session = S.session;
    host.graceTimer = setTimeout(() => {
      if (!host || S.session !== session) return;
      host.graceUntil = 0;
      if (host.phase === 'lobby') host.players = host.players.filter(p => p.connected);
      hostBroadcast();
      if (host.phase === 'bidding') checkAllLocked();
      else if (host.phase === 'opening') checkAllOpened();
    }, HOST_GRACE_MS);
    if (!S.online) { setRoomUrl('', true); hostBroadcast(); return; }
    hostBroadcast();
    if (!window.Peer) { leave(); return toast('Could not load the networking library (are you online?)'); }
    // The broker can hold on to the old connection's code for a few seconds after a refresh: keep trying.
    openHostPeer(() => saved.code, attempt => attempt < 20, () => { setRoomUrl(saved.code); toast('Room restored. Players are reconnecting…', 4000); hostBroadcast(); }, 1500);
  }

  /* ---------- CLIENT ---------- */
  function joinRoom(code, attempt = 0) {
    code = String(code || '').trim().toUpperCase();
    if (code.length !== 5) return toast('Enter the 5-character room code');
    if (!window.Peer) return toast('Could not load the networking library (are you online?)');
    rememberName();
    teardown();
    const session = ++S.session;
    S.role = 'client'; S.code = code; S.online = true;
    const stored = loadSeat();
    const seat = stored && stored.code === code ? stored : null;
    if (seat && seat.pending) { ui.pending = seat.pending; ui.myLocked = seat.pending.amount; }
    const peer = new Peer();
    S.peer = peer;
    const live = () => S.session === session;
    // Had a seat (connection lost, or the host is refreshing): keep trying to take it back before giving up.
    const hadSeat = () => !!(S.myId || seat);
    const retry = msg => {
      if (!live()) return;
      if (hadSeat() && attempt < REJOIN_ATTEMPTS) {
        toast('Lost the host. Reconnecting…', 3000);
        teardown();
        const waitSession = ++S.session;
        setTimeout(() => { if (S.session === waitSession) joinRoom(code, attempt + 1); }, Math.min(5000, 1500 * (attempt + 1)));
      } else fail(msg);
    };
    const fail = msg => { if (!live()) return; toast(msg, 4000); leave(); };
    S.joinTimer = setTimeout(() => { if (live() && !S.snap) retry(hadSeat() ? 'Could not reconnect to the room.' : 'Could not reach the room.'); }, JOIN_TIMEOUT_MS);
    peer.on('error', err => {
      if (!live()) return;
      if (err.type === 'peer-unavailable') return retry(hadSeat() ? 'The host has left the game.' : 'No room with that code.');
      retry('Network error: ' + (err.type || err.message));
    });
    peer.on('open', () => {
      if (!live()) return;
      const conn = peer.connect(PREFIX + code, { reliable: true });
      S.hostConn = conn;
      conn.on('open', () => { if (live()) conn.send({ t: 'join', name: myName(), v: VERSION, seat: seat ? { id: seat.id, secret: seat.secret } : null }); });
      conn.on('data', m => {
        if (!live() || !m || typeof m !== 'object') return;
        if (m.t === 'welcome') {
          if (m.v !== VERSION) return fail(REFRESH_MSG);
          if (seat && seat.id !== m.id) { ui.pending = null; ui.myLocked = null; } // got a new seat, not the old one
          S.myId = m.id; attempt = 0; ui.sentTurn = -1; ui.opened = -1;
          saveSeat({ code, id: m.id, secret: m.secret, pending: ui.pending });
          setRoomUrl(code);
        } else if (m.t === 'reject') { saveSeat(null); fail(m.reason); }
        else if (m.t === 'kicked') { saveSeat(null); fail('The host removed you from the room.'); }
        else if (m.t === 'snap' && m.snap) { clearTimeout(S.joinTimer); applySnap(m.snap); }
      });
      conn.on('close', () => retry('Disconnected from host'));
    });
  }
  function sendBid(amount) {
    const snap = S.snap; if (!snap || snap.phase !== 'bidding') return;
    const s = seal(snap.turn, S.myId, amount);
    if (S.role === 'host') return hostOnCommit('h', snap.turn, s.hash, { amount: s.amount, salt: s.salt });
    if (!S.hostConn || !S.hostConn.open) { ui.sentTurn = -1; return toast('Not connected to the host'); }
    ui.pending = { turn: snap.turn, amount: s.amount, salt: s.salt };
    const seat = loadSeat(); if (seat) saveSeat(Object.assign(seat, { pending: ui.pending }));
    S.hostConn.send({ t: 'commit', turn: snap.turn, hash: s.hash });
  }
  /** Client side of the sealed-bid protocol, run on every snapshot. */
  function clientProtocol(snap) {
    if (S.role !== 'client') return;
    // Remember every commitment we see, so the host can't swap one at reveal time.
    if (snap.phase === 'bidding' || snap.phase === 'opening') {
      const seen = ui.seen[snap.turn] || (ui.seen[snap.turn] = {});
      for (const [id, hash] of Object.entries(snap.commits || {})) if (!seen[id]) seen[id] = hash;
    }
    if (snap.phase === 'opening' && ui.pending && ui.pending.turn === snap.turn && ui.opened !== snap.turn && snap.locked.includes(S.myId)) {
      ui.opened = snap.turn;
      if (S.hostConn && S.hostConn.open) S.hostConn.send({ t: 'open', turn: snap.turn, amount: ui.pending.amount, salt: ui.pending.salt });
    }
    if ((snap.phase === 'reveal' || snap.phase === 'over') && snap.last && ui.verified !== snap.last.turn) {
      ui.verified = snap.last.turn;
      if (!verifyRound(snap.last)) toast('Warning: the revealed bids don\'t match the sealed bids. The host may be cheating.', 8000);
      const seat = loadSeat(); if (seat && seat.pending) { seat.pending = null; saveSeat(seat); }
      ui.pending = null;
    }
  }
  function verifyRound(last) {
    const seen = ui.seen[last.turn] || {};
    const openings = last.openings || {}, commits = last.commits || {};
    for (const [id, bid] of Object.entries(last.bids)) {
      const o = openings[id];
      if (!o) { if (bid !== 0) return false; continue; }
      const hash = E.sha256(E.commitText(last.turn, id, o.amount, o.salt));
      if (hash !== commits[id] || (seen[id] && seen[id] !== hash)) return false;
      if (bid > E.clampBid(o.amount, Infinity)) return false;
    }
    if (ui.pending && ui.pending.turn === last.turn && openings[S.myId] && openings[S.myId].amount !== ui.pending.amount) return false;
    return true;
  }

  function setRoomUrl(code, solo) { history.replaceState(null, '', location.pathname + (code ? '?room=' + code : solo ? '?solo' : '')); }
  /** Drop the network side of the current session without touching the screen. */
  function teardown() {
    clearTimeout(S.joinTimer);
    if (host) { clearHostTimers(); clearTimeout(host.graceTimer); host.token++; for (const c of Object.values(host.conns)) try { c._pid = null; c.close(); } catch (e) {} }
    host = null;
    const peer = S.peer; S.peer = null; S.hostConn = null;
    S.role = null; S.snap = null;
    if (peer) try { peer.destroy(); } catch (e) {}
  }
  function leave() {
    const wasClient = S.role === 'client', wasHost = S.role === 'host';
    S.session++;
    teardown();
    if (wasClient) saveSeat(null);
    if (wasHost) clearHostSave();
    S.myId = null; S.code = '';
    clearInterval(ui.timer);
    ui = freshUi();
    $('#modal-over').classList.add('hidden');
    setRoomUrl('');
    show('home');
  }

  /* ---------- RENDER ---------- */
  function applySnap(snap) {
    S.snap = snap;
    if (snap.phase === 'reveal') S.countdownEnd = Date.now() + snap.nextIn;
    if (snap.phase === 'bidding') S.bidEnd = snap.bidIn ? Date.now() + snap.bidIn : 0;
    if (snap.phase !== 'over') ui.overDismissed = false;
    clientProtocol(snap);
    if (snap.phase === 'lobby') { show('lobby'); $('#modal-over').classList.add('hidden'); renderLobby(snap); }
    else { show('game'); renderGame(snap); }
  }
  const isHost = () => S.role === 'host';
  const pById = (snap, id) => snap.players.find(p => p.id === id);

  function renderLobby(snap) {
    $('#room-code').textContent = snap.online ? snap.code : 'SOLO';
    $('#btn-copy').classList.toggle('hidden', !snap.online);
    $('#pl-count').textContent = `(${snap.players.length}/${MAX_PLAYERS})`;
    const ul = $('#lobby-players'); ul.replaceChildren();
    for (const p of snap.players) {
      const canRemove = isHost() && p.id !== 'h';
      ul.append(h('li', { style: `--pc:${p.color}` },
        h('span', { class: 'grow' }, p.name, p.id === S.myId ? ' (you)' : ''),
        p.id === 'h' ? h('span', { class: 'tagpill' }, 'host') : null,
        p.bot ? h('span', { class: 'tagpill' }, 'bot') : null,
        canRemove ? h('button', { title: p.bot ? 'Remove bot' : `Remove ${p.name} from the room`, 'aria-label': `Remove ${p.name}`, onclick: () => removePlayer(p.id) }, '×') : null));
    }
    $('#host-controls').classList.toggle('hidden', !isHost());
    $('#guest-wait').classList.toggle('hidden', isHost());
    const c = snap.config;
    const fields = { V: c.V, X: c.X, Y: c.Y, T: c.bidSeconds || 0 };
    for (const [k, v] of Object.entries(fields)) { const el = $('#cfg-' + k); if (document.activeElement !== el && isHost()) el.value = v; }
    const err = E.validateConfig(c);
    $('#cfg-summary').textContent = err && !isHost() ? 'The host is changing the settings…' :
      `${plural(snap.players.length, 'player')} · ${c.V} volume each · ${c.X} max rounds · first to ${plural(c.Y, 'win')}` +
      (c.bidSeconds ? ` · ${c.bidSeconds}s to bid` : '') + (c.tieRule === 'rerun' ? ' · ties replay the round' : '') + (snap.hideVolume ? ' · opponents\' volume hidden' : '');
    $('#cfg-tie').checked = c.tieRule === 'rerun';
    $('#cfg-hide').checked = !!snap.hideVolume;
  }

  function renderGame(snap) {
    const cfg = snap.config;
    const me = pById(snap, S.myId);
    const bidding = snap.phase === 'bidding', opening = snap.phase === 'opening';
    const showLast = snap.last && (snap.phase === 'reveal' || snap.phase === 'over');
    const lastRoundNo = snap.last ? snap.last.round : 0;

    // round track
    const track = $('#track'); track.replaceChildren();
    for (let r = 1; r <= cfg.X; r++) {
      const hr = [...snap.history].reverse().find(x => x.round === r && !x.rerun);
      const w = hr && hr.winnerId ? pById(snap, hr.winnerId) : null;
      const cur = !snap.over && r === snap.round && (bidding || opening || snap.phase === 'reveal');
      track.append(h('div', { class: 'tile' + (hr ? (w ? '' : ' tie') : ' future') + (cur ? ' now' : ''), title: hr ? (w ? `Won by ${w.name}` : 'No winner') : '' },
        h('span', {}, r), h('span', { class: 'pip', style: w ? `background:${w.color}` : '' })));
    }
    $('#goal').textContent = `First to ${plural(cfg.Y, 'win')} · ${cfg.X} rounds max · ${cfg.V} volume each`;

    // seats
    const seats = $('#seats'); seats.replaceChildren();
    for (const p of snap.players) {
      const bid = showLast ? snap.last.bids[p.id] : undefined;
      const lockedNow = (bidding || opening) && snap.locked.includes(p.id);
      const isWin = showLast && snap.last.winnerId === p.id;
      const pips = Array.from({ length: cfg.Y }, (_, i) => h('i', { class: i < p.wins ? 'on' : '' }));
      let status = '';
      if (!p.connected) status = 'disconnected';
      else if (bidding) status = lockedNow ? 'bid sealed' : 'thinking…';
      else if (opening) status = !lockedNow ? 'no bid' : snap.opened.includes(p.id) ? 'opened' : 'opening…';
      else if (isWin) status = 'won the round';
      const bidTxt = showLast ? fmt(bid) : lockedNow ? '✓' : '';
      seats.append(h('div', { class: 'seat' + (p.id === S.myId ? ' me' : '') + (isWin ? ' winner' : '') + (!p.connected ? ' out' : ''), style: `--pc:${p.color}` },
        h('div', { class: 'nm' }, p.name + (p.bot ? ' · bot' : '') + (p.id === S.myId ? ' (you)' : '')),
        h('div', { class: 'vol' }, h('b', {}, p.volume == null ? '?' : fmt(p.volume)), ' vol'),
        h('div', { class: 'bidval' + (isWin ? ' win' : '') }, bidTxt),
        h('div', { class: 'wins', title: `${p.wins}/${cfg.Y} wins` }, pips),
        h('div', { class: 'status' }, status)));
    }

    // centre banner
    const center = $('#center'); center.replaceChildren();
    clearInterval(ui.timer);
    const countdown = (end, el) => { const tick = () => { el.textContent = Math.max(0, Math.ceil((end() - Date.now()) / 1000)); }; tick(); ui.timer = setInterval(tick, 250); };
    if (bidding) {
      const waiting = snap.players.filter(p => p.connected && !snap.locked.includes(p.id)).length;
      const again = snap.last && snap.last.rerun && snap.last.round === snap.round;
      const cd = h('b', {}, '');
      center.append(h('span', { class: 'banner' }, `Round ${snap.round} of ${cfg.X}${again ? ' (replay after tie)' : ''} — place your bids `, h('b', {}, `(${waiting} still choosing)`),
        S.bidEnd ? [' · ', cd, 's left'] : null));
      if (S.bidEnd) countdown(() => S.bidEnd, cd);
    } else if (opening) {
      center.append(h('span', { class: 'banner' }, 'All bids are sealed. Opening them…'));
    } else if (snap.phase === 'reveal') {
      const w = snap.last.winnerId ? pById(snap, snap.last.winnerId) : null;
      const txt = w ? [h('b', {}, w.name), ` wins round ${lastRoundNo} with ${snap.last.bids[w.id]}`] : [h('b', {}, 'No winner'), ` in round ${lastRoundNo} — ${snap.last.rerun ? 'top bid tied, round will be replayed' : Object.values(snap.last.bids).some(b => b > 0) ? 'top bid was tied' : 'nobody bid'}`];
      const cd = h('b', {}, '');
      center.append(h('span', { class: 'banner' }, txt, ' · next round in ', cd, 's '), isHost() ? h('button', { class: 'btn', style: 'margin-left:10px;padding:6px 12px', onclick: hostNext }, 'Skip') : null);
      countdown(() => S.countdownEnd, cd);
    } else if (snap.phase === 'over') {
      center.append(h('span', { class: 'banner' }, 'Game over. '), h('button', { class: 'btn', style: 'padding:6px 12px', onclick: () => { ui.overDismissed = false; renderOver(snap); } }, 'Show results'));
    }

    renderBidPanel(snap, me);
    renderLog(snap);
    if (snap.phase === 'over' && !ui.overDismissed) renderOver(snap); else $('#modal-over').classList.add('hidden');
  }

  /** Seal the current bid once per turn: a second seal with a new salt would no longer match what the host holds. */
  function lockIn() {
    const snap = S.snap;
    if (!snap || snap.phase !== 'bidding' || ui.sentTurn === snap.turn || snap.locked.includes(S.myId)) return;
    ui.sentTurn = snap.turn; ui.myLocked = ui.myBid;
    sendBid(ui.myBid);
  }
  function renderBidPanel(snap, me) {
    const panel = $('#bidpanel');
    const active = (snap.phase === 'bidding' || snap.phase === 'opening') && me && me.connected && (snap.phase === 'bidding' || snap.locked.includes(S.myId));
    panel.classList.toggle('hidden', !active);
    if (!active) { ui.bidSig = ''; return; }
    const locked = snap.locked.includes(S.myId);
    const sig = [snap.turn, me.volume, locked ? 1 : 0].join('|');
    if (sig === ui.bidSig) return;
    ui.bidSig = sig;
    panel.replaceChildren();
    if (locked) {
      panel.append(h('div', { class: 'bid-big' }, fmt(ui.myLocked == null ? '✔' : ui.myLocked)), h('div', { class: 'waiting' }, 'Bid sealed. Waiting for the others…'));
      return;
    }
    ui.myBid = 0; ui.myLocked = null;
    const big = h('div', { class: 'bid-big', id: 'bid-big' }, '0');
    const range = h('input', { type: 'range', min: 0, max: me.volume, value: 0, step: 1, 'aria-label': 'Bid amount' });
    const left = h('b', {}, me.volume);
    const set = v => { ui.myBid = E.clampBid(v, me.volume); range.value = ui.myBid; big.textContent = ui.myBid; left.textContent = me.volume - ui.myBid; };
    range.addEventListener('input', () => set(range.value));
    const chip = (label, cls, fn) => h('button', { class: 'chipbtn ' + cls, onclick: () => set(fn(ui.myBid)) }, label);
    panel.append(
      big,
      h('div', { class: 'bid-sub' }, 'You hold ', h('b', {}, me.volume), ' volume · you would keep ', left),
      range,
      h('div', { class: 'chips' },
        chip('+1', 'c1', v => v + 1), chip('+5', 'c5', v => v + 5), chip('+10', 'c10', v => v + 10), chip('+25', 'c25', v => v + 25),
        chip('½', 'cm', () => Math.floor(me.volume / 2)), chip('All', 'cm', () => me.volume), chip('Clear', 'cm', () => 0)),
      h('div', { class: 'lockrow' }, h('button', { class: 'btn primary', onclick: lockIn }, 'Lock in bid')),
      h('div', { class: 'hint' }, 'Enter locks in your bid'));
  }

  function renderLog(snap) {
    const t = $('#log'); t.replaceChildren();
    if (!snap.history.length) { t.append(h('tr', {}, h('td', {}, 'No rounds played yet.'))); return; }
    t.append(h('tr', {}, h('th', {}, 'Round'), snap.players.map(p => h('th', { style: `color:${p.color}` }, p.name))));
    for (const r of snap.history) t.append(h('tr', {}, h('td', {}, r.round + (r.rerun ? ' ↻' : '')), snap.players.map(p => h('td', { class: r.winnerId === p.id ? 'w' : '' }, r.bids[p.id] ?? '–'))));
  }

  function renderOver(snap) {
    const w = snap.winnerId ? pById(snap, snap.winnerId) : null;
    const lastRound = snap.history.length ? snap.history[snap.history.length - 1].round : 0;
    const replays = snap.history.filter(r => r.rerun).length;
    $('#over-title').textContent = w ? `${w.name} wins.` : 'Draw.';
    $('#over-sub').textContent = w ? `${w.name} reached ${plural(snap.config.Y, 'round win')} in round ${lastRound}${replays ? ` (after ${plural(replays, 'replay')})` : ''}.` : `${snap.config.X} rounds passed without a winner.`;
    const A = snap.analysis;
    const t = $('#over-table'); t.replaceChildren(
      h('tr', {}, ['Player', 'Wins', 'Volume left', 'Total spent', 'Spent on lost rounds', 'Overpaid on wins*'].map(x => h('th', {}, x))),
      ...snap.players.map(p => h('tr', {}, h('td', { style: `color:${p.color};font-weight:800` }, p.name, p.id === S.myId ? ' (you)' : ''),
        h('td', {}, p.wins), h('td', {}, p.volume), h('td', {}, A[p.id].spent), h('td', {}, A[p.id].spentOnLosses), h('td', {}, A[p.id].wastedOnWins))),
      h('tr', {}, h('td', { colspan: 6, style: 'font-size:12px;color:var(--muted);text-align:left;white-space:normal' }, '*Volume bid beyond the minimum needed to win (second-highest bid + 1) — a measure of overbidding.')));
    const bySpent = [...snap.players].sort((a, b) => A[b.id].spent - A[a.id].spent)[0];
    const bySunk = [...snap.players].sort((a, b) => A[b.id].spentOnLosses - A[a.id].spentOnLosses)[0];
    $('#over-insight').textContent = `Biggest spender: ${bySpent.name} (${A[bySpent.id].spent} volume, ${plural(bySpent.wins, 'win')}). ` +
      (A[bySunk.id].spentOnLosses > 0 ? `Most volume sunk into rounds that were lost: ${bySunk.name} (${A[bySunk.id].spentOnLosses}). That's the all-pay auction at work.` : '');
    $('#btn-rematch').classList.toggle('hidden', !isHost());
    $('#modal-over').classList.remove('hidden');
  }
  function dismissOver() { ui.overDismissed = true; $('#modal-over').classList.add('hidden'); }

  /* ---------- wiring ---------- */
  function openModal(name) { $('#modal-' + name).classList.remove('hidden'); }
  $$('[data-modal]').forEach(b => b.addEventListener('click', () => openModal(b.dataset.modal)));
  $$('[data-close]').forEach(b => b.addEventListener('click', () => b.closest('.modal').classList.add('hidden')));
  $$('#modal-rules,#modal-science').forEach(m => m.addEventListener('click', e => { if (e.target === m) m.classList.add('hidden'); }));
  $('#over-close').onclick = dismissOver;
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      const open = ['#modal-science', '#modal-rules'].map(s => $(s)).find(m => !m.classList.contains('hidden'));
      if (open) open.classList.add('hidden');
      else if (!$('#modal-over').classList.contains('hidden')) dismissOver();
      return;
    }
    if (e.key === 'Enter' && !e.repeat) {
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'button' || tag === 'a' || (tag === 'input' && e.target.type !== 'range')) return; // let those handle Enter
      const snap = S.snap;
      if (snap && snap.phase === 'bidding' && !$('#bidpanel').classList.contains('hidden') && !snap.locked.includes(S.myId)) { e.preventDefault(); lockIn(); }
    }
  });
  $('#btn-create').onclick = () => createRoom(true);
  $('#btn-solo').onclick = () => createRoom(false);
  $('#btn-join').onclick = () => joinRoom($('#in-code').value);
  $('#in-code').addEventListener('keydown', e => { if (e.key === 'Enter') joinRoom(e.target.value); });
  $('#btn-leave').onclick = () => { if (confirm('Leave this game?')) leave(); };
  $('#btn-over-leave').onclick = leave;
  $('#btn-addbot').onclick = addBot;
  $('#btn-start').onclick = hostStart;
  $('#btn-rematch').onclick = hostRematch;
  $('#btn-copy').onclick = async () => {
    const url = `${location.origin}${location.pathname}?room=${S.code}`;
    try { await navigator.clipboard.writeText(url); toast('Invite link copied'); } catch (e) { prompt('Copy this invite link:', url); }
  };
  $('#cfg-tie').addEventListener('change', () => { if (host) { host.config = readConfig(); hostBroadcast(); } });
  $('#cfg-hide').addEventListener('change', e => { if (host) { host.hideVolume = e.target.checked; hostBroadcast(); } });
  for (const k of ['V', 'X', 'Y', 'T']) $('#cfg-' + k).addEventListener('input', () => { if (host) { host.config = readConfig(); $('#cfg-err').textContent = ''; hostBroadcast(); } });

  try { $('#in-name').value = localStorage.getItem('outbid-name') || ''; } catch (e) {}
  const roomParam = (new URLSearchParams(location.search).get('room') || '').toUpperCase().slice(0, 5);
  const savedHost = loadHostSave();
  const params = new URLSearchParams(location.search);
  if (savedHost && (savedHost.online ? roomParam === savedHost.code : params.has('solo'))) resumeHost(savedHost); // the host refreshed
  else if (roomParam) {
    $('#in-code').value = roomParam;
    const seat = loadSeat();
    if (seat && seat.code === roomParam) joinRoom(roomParam); // came back after a refresh: retake the seat
    else toast('Enter your name and press Join');
  }

  // exposed for debugging/tests
  window.__outbid = { S, get host() { return host; } };
})();
