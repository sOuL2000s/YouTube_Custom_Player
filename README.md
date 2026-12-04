# Couchside — watch, talk and sketch together

**Couchside** is a YouTube-style player built for watching *with* people. It plays **any** YouTube content through the official embedded player (search, playlists, mixes, channels, queue, autoplay, miniplayer) and adds a room where friends watch in perfect sync and also **talk with their voice, turn on their cameras, share their screens, react with emoji and draw together on a shared whiteboard**. No accounts, no limits, nothing to install.

A small Python backend (stdlib HTTP server + yt-dlp for metadata) powers it; the frontend is dependency-free ES modules.

> *Why "Couchside"?* It is the feeling of sitting on the same couch: the video in front of you, your friends right beside you. (Renaming is a handful of strings; see "Branding" below.)

**What you can paste into the search box:** video links (watch, youtu.be, shorts, live, embed, music.youtube.com, clips, `&t=` timestamps), playlist and mix links (`PL…`, `RD…`, `OLAK5uy…`), channel links (`/@handle`, `/channel/UC…`, `/c/`, `/user/`), a bare 11-character video ID, a `@handle`, or normal search text.

## Features
- Search with type (videos / playlists / channels / live / Shorts), date, duration and sort filters; infinite scroll; suggestions; recent searches
- Watch page: description with clickable timestamps and chapters, comments, speed control, up-next recommendations, theater mode
- Playlists and mixes with pagination (hundreds of items), shuffle, loop (off / all / one), private/deleted items filtered out
- Channel pages (Videos, Shorts, Live, Playlists) with banner and avatar
- Queue with drag-and-drop, play next, saved videos, watch history
- Persistent player: keeps playing while you browse (floating miniplayer), Media Session / media keys
- **Miniplayer button + `i` shortcut** (like YouTube's): pop the video out into a draggable floating player from the watch page, snap it to any corner, and expand it back with one click or `i` again
- **Sign in with Google** (optional): your subscriptions feed, liked videos, playlists and subscriptions
- **Phone friendly**: bottom-sheet panels (tap outside, swipe down, X or Escape to close), no sideways scrolling
- **Watch Together**: create or join a room and watch the same video in sync — play, pause, seek, speed, video changes, a shared queue, chat, host controls (lock/unlock, hand over host); the queue shows who added each video. No accounts, no limits on rooms or people
- **Voice, camera and screen sharing** in every room (peer-to-peer WebRTC), with speaking indicators, device pickers and a full-size view of anybody's shared screen
- **Shared whiteboard** (pen, highlighter, eraser, line, arrow, rectangle, ellipse, text, colours, sizes, undo / redo, live cursors, save as PNG) and **emoji reactions**
- Friendly handling of unplayable videos (embedding disabled, removed, age-restricted) with auto-skip and "Watch on YouTube"
- Fallbacks: oEmbed metadata when yt-dlp is blocked; YouTube's own playlist player when a playlist can't be read
- Keyboard shortcuts (press `?`), dark/light theme, responsive layout, reduced-motion support
- Free-hosting friendly: wake-up overlay (with a tiny game) while a sleeping backend starts

## Watch Together
Click **Watch together** (top bar, or press `w`), pick a name and **Start a room**. Share the 6-character code or the invite link; anyone who opens it can join in a click — nothing to install, no sign-up.

- Everyone's player follows the room: pausing, seeking, changing speed or picking another video applies for all. Late joiners jump straight to the current moment.
- **Lock** (host only) limits playback control to the host; chat and adding to the shared queue stay open. If the host leaves, someone else is promoted automatically.
- Reloading the page rejoins your room; if the server restarts, the room is rebuilt from the connected clients.
- There are no user-facing limits (rooms, people, duration). Only technical safety nets exist: input sanitising and flood protection per connection; empty rooms are dropped after 6 hours; disconnected people are removed after a 25 s grace period.
- Rooms live in server memory (no database). Transport is Server-Sent Events + plain POSTs, so it works on free hosting such as Render without WebSockets.

### Voice, camera and screen sharing
A control bar appears at the bottom of the screen while you are in a room (same bar on phones):

| Button | What it does | Key |
|---|---|---|
| Microphone | Talk to the room. The mic is **off until you turn it on**, and fully released when you turn it off | `v` |
| Camera | Show your face; tiles appear at the top right, click one to enlarge | `c` |
| Screen | Share a tab, window or your whole screen (with sound where the browser supports it). Others get a "Watch" notice | |
| Reactions | 👍 ❤️ 😂 😮 👏 🔥 🎉 😢 float up on everybody's screen | |
| Whiteboard | Open the shared board | `b` |
| Settings | Pick microphone, camera and speakers, set the volume of others, see your input level | |

- **How it works:** audio and video go **directly between browsers** (WebRTC, a "mesh"); our server only relays tiny connection messages. That makes it free to run and private, but every sender uploads one copy per listener. Bitrate is shared automatically, and voice-only rooms stay light. It is comfortable for roughly **2–6 people with cameras**, and much larger rooms with only a few people on camera or screen (listening costs very little).
- **Echo:** wear headphones, especially when you share your screen with sound. Echo cancellation and noise suppression are on by default.
- **Privacy & permissions:** nothing is requested until you press a button; your browser then asks. If you blocked access earlier, allow it in the address bar's site settings. Voice, camera and screen need a **secure page** (`https://`, or `http://localhost`).
- **Browsers:** voice and camera work in current Chrome, Edge, Firefox and Safari, on phones too. **Screen sharing needs a computer**: phone browsers do not offer it, so the button is hidden there.
- **Strict networks (school, office, some mobile carriers):** a direct connection is sometimes impossible and needs a relay (TURN) server. Public STUN servers are used by default, which works for most home networks. To make it work everywhere, set the TURN variables below; see "Optional: TURN relay".
- Shortcuts `v`, `c`, `b` only work inside a room and never while typing.

### Whiteboard
Press **b** or the pencil button. Everyone in the room draws on the same 16:9 sheet at once and watches strokes appear live; people who join later (or reconnect) get the whole board.

- Tools (keys while the board is open): pen `p`, highlighter `h`, eraser `e`, line `l`, arrow `a`, rectangle `r`, ellipse `o`, text `t`; `[` and `]` change the brush size. 10 colours plus a colour picker.
- **Undo / redo** (`Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z`) only affect *your own* strokes. **Clear** empties the board for everybody and asks twice. **Save** downloads a PNG.
- You see everyone's pointer with their name. While the board is open the video keeps playing and the call bar stays available, so you can talk and sketch at the same time.
- The board is stored in the room on the server (up to 3,000 strokes), is deleted with the room, and survives a server restart as long as somebody stays connected. Works with mouse, touch and pen.

> **About picture-in-picture:** YouTube's embedded player lives in a cross-origin iframe, so browsers do not allow a true OS-level PiP window for it. The miniplayer is an in-page floating player that keeps playing while you browse the app.

## Sign in with Google (your own feed)
The **Sign in** button (top right) connects a Google account and unlocks **Subscriptions** (newest uploads from your channels, also shown on Home), **Liked videos**, **Your playlists** (private ones too, with Play all / Shuffle / Add to queue) and your **subscription list**.

- Read-only: only the `youtube.readonly` and basic profile scopes are requested, so Couchside can never change anything in your account. The Google token (valid one hour) goes straight to your browser tab and is kept in `sessionStorage`; nothing is stored on the server, and **Sign out** revokes it. When it ends you get a one-click *Reconnect*.
- Playback itself needs no sign-in. Everything else keeps working signed out.
- **What YouTube does not offer any third-party app:** the personalised "Home" recommendations, watch history and Watch later. The feed is therefore built from your subscriptions (via each channel's public RSS feed through `/api/feed`, so it uses almost no API quota).

**One-time setup by whoever hosts the site (free, ~5 minutes).** If you change the site's address (for example after renaming the Render service), add the new address under *Authorized JavaScript origins* too:
1. [Google Cloud Console](https://console.cloud.google.com/apis/credentials) → create a project → enable **YouTube Data API v3**.
2. Configure the OAuth consent screen and add the scope `youtube.readonly`.
3. Create credentials → **OAuth client ID → Web application**, and add your site's address (e.g. `https://your-site.example`, and `http://localhost:8000` for local use) under *Authorized JavaScript origins*.
4. Set the environment variable `GOOGLE_CLIENT_ID` on the backend (or put `<meta name="google-client-id" content="…">` in `index.html`). A client ID is public, not a secret. Without it, the Sign in button opens a dialog that explains these steps and lets you paste an ID for your own browser.

Google keeps new apps in *Testing* mode (up to 100 listed test users) until you submit the app for verification, which is free and needed only if you want anyone to be able to sign in.

## Run locally
```bash
pip install -r backend/requirements.txt
python backend/server.py          # http://localhost:8000 (serves the frontend too)
```
Open http://localhost:8000. Set `PORT` to change the port.

## Backend options (environment variables)
| Variable | Purpose |
|---|---|
| `PORT` | Listen port (default 8000) |
| `YT_COOKIES` / `YT_COOKIES_FILE` | Netscape `cookies.txt` content / path. Fixes "Sign in to confirm you're not a bot" on cloud IPs |
| `YT_PROXY` | Proxy URL for yt-dlp requests |
| `YT_MAX_CONCURRENCY` | Parallel yt-dlp jobs (default 3) |
| `YT_DEBUG` | Verbose server logging |
| `GOOGLE_CLIENT_ID` | OAuth *Web application* client id; turns on Sign in with Google (see above) |
| `STUN_URLS` | Comma-separated STUN servers for calls (default: two public Google STUN servers) |
| `TURN_URLS` | Comma-separated TURN relay URLs, e.g. `turn:turn.example.com:3478,turns:turn.example.com:5349` (optional, see below) |
| `TURN_SECRET` | Shared secret of a coturn server using `use-auth-secret`; the backend hands out short-lived credentials (recommended) |
| `TURN_TTL` | Lifetime of those credentials in seconds (default 43200) |
| `TURN_USERNAME` + `TURN_CREDENTIAL` | Static TURN credentials, if you do not use `TURN_SECRET` |

> Playback itself goes through YouTube's embedded player and does not depend on the backend. If YouTube blocks your server's IP, search/metadata may degrade (the app falls back to oEmbed and YouTube's native playlist player) — set `YT_COOKIES` or `YT_PROXY` to restore full data.

## Optional: TURN relay (for calls on strict networks)
Voice/video normally flows directly between browsers. On some networks (corporate firewalls, symmetric NAT, a few mobile carriers) that is impossible, and a **TURN** server relays the media instead. You only need this if some friends can see the call controls but cannot hear or see each other.

1. Run a TURN server, for example [coturn](https://github.com/coturn/coturn) on a small VPS, or use a TURN provider (many have a free tier).
2. With coturn, set `use-auth-secret` and `static-auth-secret=<long random string>` in `turnserver.conf`, then give the backend `TURN_URLS=turn:your.host:3478?transport=udp,turns:your.host:5349?transport=tcp` and `TURN_SECRET=<the same string>`. With a provider, use `TURN_URLS`, `TURN_USERNAME` and `TURN_CREDENTIAL` instead.
3. Done: `GET /api/room/ice` now includes the relay and clients use it only when a direct path fails. Relayed media uses the TURN server's bandwidth.

## Deploy (Render)
`render.yaml` defines a Python web service named `couchside-watch-party-api` (`backend/`) and a static site named `couchside-watch-party` (`frontend/`), so the site lives at `https://couchside-watch-party.onrender.com` with an SPA rewrite so deep links like `/watch?v=…` work. The frontend finds the backend automatically (override: `?api=https://your-backend` in the URL, or `localStorage["ytp.api"]``).

## API
`/api/ping` `/api/health` `/api/search` `/api/suggest` `/api/video` `/api/playlist` `/api/channel` `/api/related` `/api/comments` `/api/resolve` `/api/oembed`

Account: `GET /api/auth/config` `GET /api/feed?channels=UC…,UC…` (public channel RSS, merged newest first).

Watch Together: `GET /api/room/info` `GET /api/room/time` `GET /api/room/ice` `GET /api/room/stream` (SSE) and `POST /api/room/create` `/join` `/event` `/leave`.
Room events (`POST /api/room/event`): `play` `pause` `seek` `rate` `load` `ended`, queue operations, `chat` `rename` `host` `lock` and, for calls and the board, `media` (who has mic / camera / screen on), `rtc` (offer / answer / ICE relayed to one member), `react` and `draw` (`begin` `pts` `end` `add` `remove` `clear` `cursor`).

## Tests
```bash
python -I -m unittest discover -s backend/tests      # backend (uses a fake yt-dlp, no network)
python backend/tests/dev_mock_server.py 8765          # run the real server against fake data
python e2e/run_e2e.py                                 # browser end-to-end suite (Playwright + Chrome, stubbed YouTube API)
python e2e/run_call_e2e.py                            # calls + whiteboard suite (Chrome's fake camera/microphone, a generated screen share)
```
The first e2e suite drives several browsers through a miniplayer and a multi-person room (sync, queue, lock, host handover, reload, server restart, mobile). The second one runs real WebRTC calls between browsers: two-way voice, camera on/off and renegotiation, screen share, reactions, settings, a reload mid-call, late joiners, every whiteboard tool, undo/redo, clear, PNG export, and a phone layout.
`backend/tests/parse_cases.json` is shared by the Python and JavaScript URL parsers to keep them in sync.

## Branding
The name appears in `frontend/index.html` (title, meta tags, header logo), `frontend/favicon.svg`, and the page titles set in `main.js`, `views.js`, `controls.js` and `library.js`. The accent colour is `--accent` in `frontend/assets/style.css`. Storage keys keep their old `ytp.*` prefix on purpose, so people's saved videos, history and settings survive the rename.

## Known limits
- Calls are a peer-to-peer mesh (see above): great for friends, not for webinars. For a very large audience, only a few people should turn on cameras or share a screen.
- Rooms, chat and the whiteboard live in server memory: a restart is survived while someone stays connected, but a room with nobody in it is gone.
- The embedded YouTube player cannot be captured or shared as a stream (YouTube forbids it); everybody plays the video themselves, in sync, which is also what keeps quality high.
