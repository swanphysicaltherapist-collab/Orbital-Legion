# Orbital Legion

Top-down squad shooter with online co-op for up to 4 players.

- The game is one page: `index.html` (plus the app icons, `manifest.webmanifest` and the offline worker `sw.js`). GitHub Pages serves these from the repo root.
- The co-op server (`server.js`, `package.json`, `package-lock.json`, `smoke.js`) sits in the repo root next to the game. It serves the same game page and the co-op WebSocket from one port.

## Hosting the server

| | |
|---|---|
| Folder | repo root (`server.js` and `package.json` sit next to `index.html`) |
| Node | 22 LTS or newer (tested on 22.23). `engines` in package.json says `>=22` |
| Install | `npm ci` (in the repo root) |
| Start | `npm start` |
| Test | `npm test`: starts a copy on a random free port, runs 29 checks, exits 0 on success |
| Dependencies | one: `ws` |
| Memory | about 55 MB with 20 busy rooms |

### Settings (environment)

| Name | Needed | Default | What it does |
|---|---|---|---|
| `PORT` | yes | 8080 | Port to listen on. The server listens on `0.0.0.0`, plain HTTP and ws inside. Funnel adds HTTPS. |
| `MAX_ROOMS` | no | 50 | Most squads at once. |

No database, no keys, no passwords, nothing written to disk, so `DATA_DIR` isn't used. Rooms live in memory.

### What it serves (all on `PORT`)

| Path | |
|---|---|
| `GET /` | the game (`index.html`, `sw.js`, `manifest.webmanifest` and icons; only those files are served, never the server's own files or `node_modules`) |
| `GET /health` | JSON, never cached: `{"ok":true,"version":"ol-2026-12-22b","server":"2.0.0","protocol":2,"rooms":1,"players":2,"missions":1,"uptime":123}` |
| `WS /ws` | co-op relay (`/` also accepts the upgrade) |

`version` is the game build, read from `index.html` at startup. `missions` counts squads that are in a battle right now: the host's game reports start and end. `ok` turns `false` once shutdown has begun.

Solo play runs entirely in the player's browser and never touches the server, so it doesn't show in `missions` and an update can't interrupt it. The player keeps their loaded copy until they refresh.

### Updating

- `main` is always the live version. Work in progress goes on other branches.
- Safe to switch when `/health` shows `"missions":0`.
- On `SIGTERM` the server stops taking new connections and tells every player it's restarting. It closes everything and exits with code 0, within 3 seconds at most.
- When a player connects, the server sends its game version. A page that doesn't match can't host or join, and the game shows an **Update ready · Refresh now** prompt.

### Safety

- Messages are capped at 192 KB. A busy battle snapshot is about 4 to 40 KB. Bigger messages close the connection.
- Each connection may send 60 messages a second, with a burst of 180. Extra messages are dropped, and a sustained flood is disconnected. Real play sends 12 to 25 a second.
- Every message is JSON-checked, and only real text is accepted where text is expected. Unknown messages are ignored, names are cleaned and cut to 16 characters, and the relay only accepts objects.
- Message handling is wrapped, so one bad message can only fail itself. It can't stop the server.
- Connections: at most 8 from one player address (when Funnel passes `X-Forwarded-For`) and 400 in total.
- Rejoining or joining your own room can't create ghost seats or close your own squad.
- Room codes are 6 characters from 32 letters and digits (about 1 billion combinations), drawn from a secure random source.
- Each address may try 12 wrong codes a minute, using `X-Forwarded-For` when Funnel provides it.
- Rejoin uses a random secret token per seat, compared in constant time and safe with any characters.
- Heartbeat: a ping every 30 seconds, with dead connections cut on the next beat. The game also pings every 25 seconds when idle, and reconnects if it hears nothing for 70 seconds.
- If a phone drops, that player's seat is held for 30 seconds and the game rejoins by itself, mid-mission too. If the host drops and doesn't come back in 30 seconds, the squad closes.

## Players

- **On the server's own address:** co-op works with no setup. The game connects to `wss://<same address>/ws` by itself.
- **On GitHub Pages and the phone app:** they connect to `wss://homeserver.tailc440f6.ts.net:8443/ws` by default (`MP_SERVER` in `index.html`). The Co-op tab → Server address can override it.
- **Saves:** progress is saved in the browser, per web address. Controls tab → Save data has Export (a code or a file) and Import, so players can move their progress from GitHub Pages to the server's address. Imports keep only numbers and safe text, and missing parts are filled in, so a shared save can't run code or break the game.
- **Offline:** `sw.js` keeps the last good copy of the game for offline play. It only ever saves successful (200) responses.
