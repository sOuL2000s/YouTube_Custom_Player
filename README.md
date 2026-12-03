# Tube — a YouTube-style player

A YouTube-like web app that plays **any** YouTube content through the official embedded player, with search, playlists, mixes, channels, a queue, autoplay and a persistent mini player. A small Python backend (yt-dlp) supplies metadata; the frontend is dependency-free ES modules.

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
- **Watch Together**: create or join a room and watch the same video in sync — play, pause, seek, speed, video changes, a shared queue, chat, host controls (lock/unlock, hand over host). No accounts, no limits on rooms or people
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

> **About picture-in-picture:** YouTube's embedded player lives in a cross-origin iframe, so browsers do not allow a true OS-level PiP window for it. The miniplayer is an in-page floating player that keeps playing while you browse the app.

## Sign in with Google (your own feed)
The **Sign in** button (top right) connects a Google account and unlocks **Subscriptions** (newest uploads from your channels, also shown on Home), **Liked videos**, **Your playlists** (private ones too, with Play all / Shuffle / Add to queue) and your **subscription list**.

- Read-only: only the `youtube.readonly` and basic profile scopes are requested, so Tube can never change anything in your account. The Google token (valid one hour) goes straight to your browser tab and is kept in `sessionStorage`; nothing is stored on the server, and **Sign out** revokes it. When it ends you get a one-click *Reconnect*.
- Playback itself needs no sign-in. Everything else keeps working signed out.
- **What YouTube does not offer any third-party app:** the personalised "Home" recommendations, watch history and Watch later. The feed is therefore built from your subscriptions (via each channel's public RSS feed through `/api/feed`, so it uses almost no API quota).

**One-time setup by whoever hosts the site (free, ~5 minutes):**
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

> Playback itself goes through YouTube's embedded player and does not depend on the backend. If YouTube blocks your server's IP, search/metadata may degrade (the app falls back to oEmbed and YouTube's native playlist player) — set `YT_COOKIES` or `YT_PROXY` to restore full data.

## Deploy (Render)
`render.yaml` defines a Python web service (`backend/`) and a static site (`frontend/`) with an SPA rewrite so deep links like `/watch?v=…` work. The frontend finds the backend automatically (override: `?api=https://your-backend` in the URL, or `localStorage["ytp.api"]``).

## API
`/api/ping` `/api/health` `/api/search` `/api/suggest` `/api/video` `/api/playlist` `/api/channel` `/api/related` `/api/comments` `/api/resolve` `/api/oembed`

Account: `GET /api/auth/config` `GET /api/feed?channels=UC…,UC…` (public channel RSS, merged newest first).

Watch Together: `GET /api/room/info` `GET /api/room/time` `GET /api/room/stream` (SSE) and `POST /api/room/create` `/join` `/event` `/leave`.

## Tests
```bash
python -I -m unittest discover -s backend/tests      # backend (uses a fake yt-dlp, no network)
python backend/tests/dev_mock_server.py 8765          # run the real server against fake data
python e2e/run_e2e.py                                 # browser end-to-end suite (Playwright + Chrome, stubbed YouTube API)
```
The e2e suite drives several browsers through a miniplayer and a multi-person room (sync, queue, lock, host handover, reload, server restart, mobile).
`backend/tests/parse_cases.json` is shared by the Python and JavaScript URL parsers to keep them in sync.
