# OUTBID

A game of strategy, scarcity and game theory. Simultaneous secret bids; the highest bid wins the round, but only if nobody matched it (a tie at the top means nobody wins). **Everyone pays what they bid**. First to Y wins within X rounds.

Peer-to-peer in the browser: the host creates a room, friends join with a 5-letter code or invite link. Connections are WebRTC via [PeerJS](https://peerjs.com) (public broker used only for the handshake). The host's browser is the authoritative referee. Bids are sealed: each player sends a SHA-256 commitment first and opens it only once everyone has locked in, and every player checks the opened bids against the commitments, so even the host can't peek or change its own bid.

- **Create online room** → share the code/link.
- **Practice vs bots** works offline.
- Host can add bots (cautious / mixed / bold strategies), remove players in the lobby, set V, X, Y and an optional bid timer.
- A player who drops out mid-game gets their seat back by refreshing the page (or automatically, if the connection blips).
- If the host refreshes, the room comes back with the same code and game state, and players reconnect automatically. The host's tab keeps the game for 30 minutes; pressing Leave ends the room.

## Files

- `engine.js` — pure rules engine (resolution, ties, draw, post-game analysis, bots)
- `app.js` — UI and host-authoritative networking
- `index.html`, `style.css` — felt-table UI, rules and "The Science" pages
- `vendor/peerjs.min.js` — PeerJS 1.5.4, vendored so online play doesn't depend on a CDN (MIT, see `vendor/peerjs.LICENSE`)
- `serve.js` — local static server: `node serve.js` then open http://localhost:8080

## Tests

`npm test` runs the engine tests (`engine.test.js`). They also run on every push via GitHub Actions.
