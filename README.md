# Tube — a YouTube-style player

A YouTube-like web app that plays **any** YouTube content through the official embedded player, with search, playlists, mixes, channels, a queue, autoplay and a persistent mini player. A small Python backend (yt-dlp) supplies metadata; the frontend is dependency-free ES modules.

**What you can paste into the search box:** video links (watch, youtu.be, shorts, live, embed, music.youtube.com, clips, `&t=` timestamps), playlist and mix links (`PL…`, `RD…`, `OLAK5uy…`), channel links (`/@handle`, `/channel/UC…`, `/c/`, `/user/`), a bare 11-character video ID, a `@handle`, or normal search text.

## Features
- Search with type (videos / playlists / channels / live / Shorts), date, duration and sort filters; infinite scroll; suggestions; recent searches
- Watch page: description with clickable timestamps and chapters, comments, speed control, up-next recommendations, theater mode
- Playlists and mixes with pagination (hundreds of items), shuffle, loop (off / all / one), private/deleted items filtered out
- Channel pages (Videos, Shorts, Live, Playlists) with banner and avatar
- Queue with drag-and-drop, play next, saved videos, watch history
- Persistent player: keeps playing while you browse (floating mini player), Media Session / media keys
- Friendly handling of unplayable videos (embedding disabled, removed, age-restricted) with auto-skip and "Watch on YouTube"
- Fallbacks: oEmbed metadata when yt-dlp is blocked; YouTube's own playlist player when a playlist can't be read
- Keyboard shortcuts (press `?`), dark/light theme, responsive layout, reduced-motion support
- Free-hosting friendly: wake-up overlay (with a tiny game) while a sleeping backend starts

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

> Playback itself goes through YouTube's embedded player and does not depend on the backend. If YouTube blocks your server's IP, search/metadata may degrade (the app falls back to oEmbed and YouTube's native playlist player) — set `YT_COOKIES` or `YT_PROXY` to restore full data.

## Deploy (Render)
`render.yaml` defines a Python web service (`backend/`) and a static site (`frontend/`) with an SPA rewrite so deep links like `/watch?v=…` work. The frontend finds the backend automatically (override: ``?api=https://your-backend` in the URL, or `localStorage["ytp.api"]``).

## API
`/api/ping` `/api/health` `/api/search` `/api/suggest` `/api/video` `/api/playlist` `/api/channel` `/api/related` `/api/comments` `/api/resolve` `/api/oembed`

## Tests
```bash
python -I -m unittest discover -s backend/tests      # backend (uses a fake yt-dlp, no network)
python backend/tests/dev_mock_server.py 8765          # run the real server against fake data
```
`backend/tests/parse_cases.json` is shared by the Python and JavaScript URL parsers to keep them in sync.
