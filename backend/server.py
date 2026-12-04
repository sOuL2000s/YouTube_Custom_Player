#!/usr/bin/env python3
"""
YouTube Custom Player - backend
===============================

A small, dependency-light API (only ``yt-dlp``) that powers the frontend:

    GET /api/health | /api/ping      liveness probe (also reports the yt-dlp version)
    GET /api/search                  mixed search: videos, playlists, channels, live
                                     (?q=&page=&size=&type=&date=&duration=&sort=)
    GET /api/suggest?q=              YouTube autocomplete
    GET /api/refine?q=               "related searches" chips
    GET /api/video?id=               rich metadata (description, chapters, counts ...)
    GET /api/playlist?url=|list=     playlist / album / mix, paginated (?start=&limit=)
    GET /api/channel?ref=&tab=       channel header + videos / shorts / live / playlists
    GET /api/related?id=             "up next" recommendations (YouTube mix radio)
    GET /api/comments?id=            top / newest comments
    GET /api/resolve?q=              classify any pasted URL / ID / handle
    GET /api/oembed?id=              tiny metadata fallback that never needs yt-dlp
    GET /api/feed?channels=UC..,UC.. latest uploads of many channels (public RSS) - the signed-in feed
    GET /api/room/ice                STUN/TURN servers for voice, video and screen sharing (WebRTC)
    GET /api/auth/config             public Google OAuth client id ("Sign in with Google"), if configured

    Watch Together (see rooms.py - rooms, chat, shared queue and a synced playback clock):
    POST /api/room/create | join | event | leave      JSON bodies
    GET  /api/room/stream?code=&token=                Server-Sent Events (live room updates)
    GET  /api/room/info?code=   /api/room/time        invite preview / clock offset

It also serves the ``frontend/`` folder (with a single-page-app fallback so that
``/watch?v=...`` style links work), so ``python server.py`` is all you need locally.

Environment variables (all optional)
------------------------------------
PORT                 port to listen on (default 8000)
YT_COOKIES           contents of a Netscape cookies.txt  (helps when YouTube shows a
                     "sign in to confirm you're not a bot" wall to data-centre IPs)
YT_COOKIES_FILE      path to a cookies.txt file (alternative to YT_COOKIES)
YT_PROXY             proxy URL passed to yt-dlp, e.g. http://user:pass@host:port
YT_MAX_CONCURRENCY   max simultaneous yt-dlp extractions (default 6)
YT_DEBUG             set to 1 to log every request
STUN_URLS, TURN_URLS, TURN_SECRET | TURN_USERNAME + TURN_CREDENTIAL   see backend/ice.py (voice/video relay)
GOOGLE_CLIENT_ID     OAuth "Web application" client id; turns on Sign in with Google (own feed, likes, playlists)
"""

import base64
import http.server
import json
import os
import queue as queue_mod
import re
import socketserver
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import feed as feed_mod
import ice as ice_mod
import rooms as rooms_mod
from rooms import RoomError

try:  # the API degrades gracefully (static files + oEmbed) if yt-dlp is missing
    import yt_dlp
except Exception:  # pragma: no cover
    yt_dlp = None

# --------------------------------------------------------------------------- #
#  Configuration
# --------------------------------------------------------------------------- #
PORT = int(os.environ.get("PORT", "8000"))
DEBUG = os.environ.get("YT_DEBUG", "") not in ("", "0", "false")
DIRECTORY = os.path.dirname(os.path.abspath(__file__))
FRONTEND_DIR = os.path.abspath(os.path.join(DIRECTORY, "..", "frontend"))
if not os.path.isdir(FRONTEND_DIR):
    FRONTEND_DIR = DIRECTORY

MAX_CONCURRENCY = max(1, int(os.environ.get("YT_MAX_CONCURRENCY", "6")))
_extract_slots = threading.BoundedSemaphore(MAX_CONCURRENCY)

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)


def _setup_cookies():
    """Return a private, writable copy of the cookies file (or None)."""
    raw = os.environ.get("YT_COOKIES", "").strip()
    path = os.environ.get("YT_COOKIES_FILE", "").strip()
    try:
        if raw:
            fd, tmp = tempfile.mkstemp(prefix="yt_cookies_", suffix=".txt")
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(raw.replace("\\n", "\n") + "\n")
            return tmp
        if path and os.path.isfile(path):
            fd, tmp = tempfile.mkstemp(prefix="yt_cookies_", suffix=".txt")
            os.close(fd)
            with open(path, "rb") as src, open(tmp, "wb") as dst:
                dst.write(src.read())
            return tmp
    except Exception as exc:  # pragma: no cover
        print(f"[warn] could not set up cookies: {exc}")
    return None


COOKIE_FILE = _setup_cookies()
PROXY = os.environ.get("YT_PROXY", "").strip() or None


# --------------------------------------------------------------------------- #
#  Tiny TTL cache
# --------------------------------------------------------------------------- #
class TTLCache:
    def __init__(self, max_items=500):
        self._data = {}
        self._lock = threading.Lock()
        self._max = max_items

    def get(self, key):
        with self._lock:
            hit = self._data.get(key)
            if not hit:
                return None
            expires, value = hit
            if expires < time.time():
                self._data.pop(key, None)
                return None
            return value

    def set(self, key, value, ttl):
        with self._lock:
            if len(self._data) >= self._max:
                now = time.time()
                for k in [k for k, (exp, _) in self._data.items() if exp < now]:
                    self._data.pop(k, None)
                while len(self._data) >= self._max:  # still full: drop oldest
                    self._data.pop(next(iter(self._data)), None)
            self._data[key] = (time.time() + ttl, value)


CACHE = TTLCache()


def cached(key, ttl, producer):
    hit = CACHE.get(key)
    if hit is not None:
        return hit
    value = producer()
    CACHE.set(key, value, ttl)
    return value


# --------------------------------------------------------------------------- #
#  Errors
# --------------------------------------------------------------------------- #
class ApiError(Exception):
    def __init__(self, status, code, message, hint=None, detail=None):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message
        self.hint, self.detail = hint, detail

    def payload(self):
        out = {"error": self.message, "code": self.code}
        if self.hint:
            out["hint"] = self.hint
        if self.detail:
            out["detail"] = self.detail
        return out


_ANSI = re.compile(r"\x1b\[[0-9;]*m")


def translate_error(exc):
    """Map a yt-dlp / network exception to a friendly ApiError."""
    if isinstance(exc, ApiError):
        return exc
    raw = _ANSI.sub("", str(exc)).strip()
    low = raw.lower()
    detail = raw[-300:]
    if "sign in to confirm" in low or "not a bot" in low:
        return ApiError(
            503, "bot_check",
            "YouTube is asking this server to prove it is not a bot.",
            hint="Self-hosting? Provide cookies via the YT_COOKIES env var (see README).",
            detail=detail)
    if "private" in low and ("playlist" in low or "video" in low):
        return ApiError(403, "private", "This item is private.", detail=detail)
    if "members-only" in low or "join this channel" in low:
        return ApiError(403, "members_only", "This is members-only content.", detail=detail)
    if "confirm your age" in low or "age-restricted" in low or "inappropriate for some users" in low:
        return ApiError(403, "age_restricted", "This is age-restricted.", detail=detail)
    if "429" in low or "too many requests" in low:
        return ApiError(429, "rate_limited", "YouTube is rate-limiting the server. Try again shortly.", detail=detail)
    if "timed out" in low or "timeout" in low:
        return ApiError(504, "timeout", "YouTube took too long to respond.", detail=detail)
    if any(s in low for s in ("does not exist", "not found", "unavailable", "removed", "terminated",
                              "no longer available", "is not a valid", "404")):
        return ApiError(404, "not_found", "That item is not available on YouTube.", detail=detail)
    return ApiError(502, "extract_failed", "Could not load this from YouTube.", detail=detail)


# --------------------------------------------------------------------------- #
#  Input classification (mirrors frontend/assets/js/parse.js)
# --------------------------------------------------------------------------- #
VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
CHANNEL_ID_RE = re.compile(r"^UC[A-Za-z0-9_-]{22}$")
BARE_PLAYLIST_RE = re.compile(
    r"^(?:PL[\w-]{16,}|UU[\w-]{22}|FL[\w-]{20,}|OLAK5uy_[\w-]{30,}|RD[\w-]{11,}|EC[\w-]{10,}|"
    r"UL[\w-]{10,}|TL[\w-]{10,}|PU[\w-]{10,}|RDMM|LM)$")
HANDLE_RE = re.compile(r"^@[\w.\-·]{3,60}$")
YT_HOST_RE = re.compile(
    r"^(?:(?:www|m|music|gaming|tv|studio)\.)?youtube(?:-nocookie)?\.com$|^youtu\.be$|^youtube\.googleapis\.com$",
    re.I)
RESERVED_PATHS = {
    "channel", "c", "user", "playlist", "watch", "w", "v", "embed", "e", "live", "watch_popup", "clip",
    "shorts", "movies", "results", "search", "shared", "hashtag", "trending", "explore", "feed", "feeds",
    "browse", "oembed", "get_video_info", "iframe_api", "s", "source", "storefront", "oops", "index",
    "account", "t", "about", "upload", "signin", "logout", "premium", "gaming", "music", "kids",
    "podcasts", "playables", "reporthistory", "tv", "yt", "attribution_link", "redirect", "pages",
}
CHANNEL_TABS = {
    "videos": "videos", "featured": "videos", "home": "videos", "about": "videos", "community": "videos",
    "shorts": "shorts", "streams": "streams", "live": "streams",
    "playlists": "playlists", "podcasts": "playlists", "releases": "playlists",
}


def parse_timestamp(value):
    """'90', '90s', '1m30s', '1h2m3s', '1:30', '1:02:03' -> seconds (or None)."""
    if value is None:
        return None
    s = str(value).strip().lower()
    if not s:
        return None
    if re.fullmatch(r"\d+(?:\.\d+)?", s):
        return int(float(s))
    m = re.fullmatch(r"(?:(\d+):)?(\d{1,2}):(\d{1,2})", s)
    if m:
        return int(m.group(1) or 0) * 3600 + int(m.group(2)) * 60 + int(m.group(3))
    m = re.fullmatch(r"(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?", s)
    if m and any(m.groups()):
        h, mi, se = (int(g or 0) for g in m.groups())
        return h * 3600 + mi * 60 + se
    return None


def looks_like_video_id(s):
    """An 11-char token is only treated as a video id when it *looks* random."""
    if not VIDEO_ID_RE.match(s):
        return False
    if re.search(r"[0-9_-]", s):
        return True
    return bool(re.search(r"[a-z]", s) and re.search(r"[A-Z]", s[1:]))


def _first(qs, *names):
    for n in names:
        if qs.get(n):
            return qs[n][0]
    return None


def parse_input(text, _depth=0):
    """Classify whatever the user typed / pasted. Never touches the network."""
    text = (text or "").strip()
    if not text:
        return {"type": "none"}

    # ---- not URL-ish: bare handle / ids / plain search text --------------------
    has_scheme = re.match(r"^[a-z][a-z0-9+.-]*://", text, re.I)
    looks_hostish = re.match(
        r"^(?:(?:www|m|music|gaming)\.)?(?:youtube(?:-nocookie)?\.com|youtu\.be)(?:[/?#]|$)", text, re.I)
    if not has_scheme and not looks_hostish:
        if HANDLE_RE.match(text):
            return {"type": "channel", "ref": text, "tab": "videos"}
        if CHANNEL_ID_RE.match(text):
            return {"type": "channel", "ref": text, "tab": "videos"}
        if BARE_PLAYLIST_RE.match(text):
            return {"type": "playlist", "list": text}
        if looks_like_video_id(text):
            return {"type": "video", "id": text}
        return {"type": "search", "q": text}

    try:
        url = urllib.parse.urlsplit(text if has_scheme else "https://" + text)
    except ValueError:
        return {"type": "search", "q": text}
    host = (url.hostname or "").lower()
    qs = urllib.parse.parse_qs(url.query)
    segs = [urllib.parse.unquote(s) for s in url.path.split("/") if s]

    # wrappers: google.com/url?q=..., youtube.com/redirect?q=..., attribution_link?u=...
    if _depth < 2:
        if host.endswith("google.com") and segs[:1] == ["url"]:
            inner = _first(qs, "q", "url")
            if inner:
                return parse_input(inner, _depth + 1)
        if YT_HOST_RE.match(host) and segs[:1] == ["redirect"]:
            inner = _first(qs, "q")
            if inner:
                return parse_input(inner, _depth + 1)
        if YT_HOST_RE.match(host) and segs[:1] == ["attribution_link"]:
            inner = _first(qs, "u")
            if inner:
                return parse_input("https://www.youtube.com" + inner, _depth + 1)

    if not YT_HOST_RE.match(host):
        return {"type": "search", "q": text, "not_youtube": True}

    start = parse_timestamp(_first(qs, "t", "start", "time_continue"))
    end = parse_timestamp(_first(qs, "end"))
    list_id = _first(qs, "list")
    index = _first(qs, "index")
    index = int(index) if index and index.isdigit() else None

    def video(vid, **extra):
        out = {"type": "video", "id": vid, "start": start, "end": end, "list": list_id, "index": index}
        out.update(extra)
        return out

    if host == "youtu.be":
        if segs and VIDEO_ID_RE.match(segs[0]):
            return video(segs[0])
        return {"type": "home"}

    head = segs[0] if segs else ""
    if not segs:
        return {"type": "home"}

    if head == "watch":
        v = _first(qs, "v")
        if v and VIDEO_ID_RE.match(v):
            return video(v)
        if list_id:
            return {"type": "playlist", "list": list_id, "index": index}
        return {"type": "home"}
    if head in ("embed", "v", "e", "w") and len(segs) > 1:
        if segs[1] == "videoseries" and list_id:
            return {"type": "playlist", "list": list_id, "index": index}
        if VIDEO_ID_RE.match(segs[1]):
            return video(segs[1])
    if head == "shorts" and len(segs) > 1 and VIDEO_ID_RE.match(segs[1]):
        return video(segs[1], short=True)
    if head == "live" and len(segs) > 1 and VIDEO_ID_RE.match(segs[1]):
        return video(segs[1], live=True)
    if head == "clip" and len(segs) > 1:
        return {"type": "clip", "id": segs[1]}
    if head == "playlist" and list_id:
        return {"type": "playlist", "list": list_id, "index": index}
    if head in ("results", "search"):
        q = _first(qs, "search_query", "q")
        return {"type": "search", "q": q} if q else {"type": "home"}
    if head == "hashtag" and len(segs) > 1:
        return {"type": "search", "q": "#" + segs[1]}
    if head == "feed":
        if len(segs) > 1 and segs[1] == "history":
            return {"type": "history"}
        return {"type": "home"}
    if head == "channel" and len(segs) > 1:
        return {"type": "channel", "ref": segs[1], "tab": CHANNEL_TABS.get(segs[2], "videos") if len(segs) > 2 else "videos"}
    if head in ("c", "user") and len(segs) > 1:
        return {"type": "channel", "ref": f"{head}/{segs[1]}", "tab": CHANNEL_TABS.get(segs[2], "videos") if len(segs) > 2 else "videos"}
    if head.startswith("@") and HANDLE_RE.match(head):
        return {"type": "channel", "ref": head, "tab": CHANNEL_TABS.get(segs[1], "videos") if len(segs) > 1 else "videos"}
    if head.lower() not in RESERVED_PATHS and re.match(r"^[\w.\-]+$", head):
        # legacy custom URLs: youtube.com/GoogleDevelopers
        return {"type": "channel", "ref": f"c/{head}", "tab": CHANNEL_TABS.get(segs[1], "videos") if len(segs) > 1 else "videos"}
    if list_id:
        return {"type": "playlist", "list": list_id, "index": index}
    v = _first(qs, "v")
    if v and VIDEO_ID_RE.match(v):
        return video(v)
    return {"type": "home"}


# --------------------------------------------------------------------------- #
#  YouTube search filter ("sp") encoder
# --------------------------------------------------------------------------- #
def _varint(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def _pb_varint_field(field, value):
    return _varint(field << 3) + _varint(value)


SEARCH_SORT = {"relevance": None, "rating": 1, "date": 2, "views": 3}
SEARCH_TYPE = {"all": None, "video": 1, "channel": 2, "playlist": 3, "movie": 4}
SEARCH_DATE = {"any": None, "hour": 1, "today": 2, "week": 3, "month": 4, "year": 5}
SEARCH_DURATION = {"any": None, "short": 1, "long": 2, "medium": 3}  # <4 min, >20 min, 4-20 min
SEARCH_FEATURES = {"hd": 4, "subtitles": 5, "cc": 6, "3d": 7, "live": 8, "4k": 14, "360": 15, "hdr": 25}


def build_search_params(type_=None, sort=None, date=None, duration=None, features=()):
    """Build YouTube's base64 protobuf ``sp`` search filter. Returns None when no filter."""
    flt = b""
    fields = []
    if SEARCH_DATE.get(date):
        fields.append((1, SEARCH_DATE[date]))
    if SEARCH_TYPE.get(type_):
        fields.append((2, SEARCH_TYPE[type_]))
    if SEARCH_DURATION.get(duration):
        fields.append((3, SEARCH_DURATION[duration]))
    for name in features or ():
        if name in SEARCH_FEATURES:
            fields.append((SEARCH_FEATURES[name], 1))
    for field, value in sorted(fields):
        flt += _pb_varint_field(field, value)
    out = b""
    if SEARCH_SORT.get(sort):
        out += _pb_varint_field(1, SEARCH_SORT[sort])
    if flt:
        out += _varint((2 << 3) | 2) + _varint(len(flt)) + flt
    return base64.b64encode(out).decode("ascii") if out else None


# --------------------------------------------------------------------------- #
#  yt-dlp helpers
# --------------------------------------------------------------------------- #
def ytdlp_version():
    try:
        return yt_dlp.version.__version__ if yt_dlp else None
    except Exception:
        return None


def ytdlp_extract(url, *, flat=True, items=None, comments=None):
    """Run one yt-dlp extraction (bounded concurrency) and return the info dict."""
    if yt_dlp is None:
        raise ApiError(503, "ytdlp_missing", "yt-dlp is not installed on the server.",
                       hint="Run: pip install -U yt-dlp")
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "skip_download": True,
        "socket_timeout": 20,
        "retries": 2,
        "extractor_retries": 2,
        "ignoreerrors": False,
        "ignore_no_formats_error": True,   # we only need metadata, never the media
        "check_formats": False,
        "extract_flat": "in_playlist" if flat else False,
        "extractor_args": {"youtubetab": {"approximate_date": ["true"]}},
    }
    if items:
        opts["playlist_items"] = items
        opts["lazy_playlist"] = True
    if not flat:
        opts["noplaylist"] = True
    if comments:
        opts["getcomments"] = True
        opts["extractor_args"]["youtube"] = {
            "max_comments": [str(comments["limit"]), str(comments["limit"]), "0", "0"],
            "comment_sort": [comments["sort"]],
        }
    if COOKIE_FILE:
        opts["cookiefile"] = COOKIE_FILE
    if PROXY:
        opts["proxy"] = PROXY
    with _extract_slots:
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=False)
                if info is None:
                    raise ApiError(404, "not_found", "That item is not available on YouTube.")
                if flat and "entries" in info and info["entries"] is not None:
                    info = dict(info)
                    info["entries"] = list(info["entries"])  # drain lazily-produced entries
                return info
        except ApiError:
            raise
        except Exception as exc:  # DownloadError, ExtractorError, socket errors ...
            raise translate_error(exc)


def _abs(url):
    if not url:
        return None
    url = str(url)
    return "https:" + url if url.startswith("//") else url


def best_thumb(e, want=320):
    """Pick a sensible thumbnail from a yt-dlp ``thumbnails`` list (or ``thumbnail``)."""
    thumbs = [t for t in (e.get("thumbnails") or []) if isinstance(t, dict) and t.get("url")]
    if thumbs:
        sized = sorted((t for t in thumbs if t.get("width")), key=lambda t: t["width"])
        for t in sized:
            if t["width"] >= want:
                return _abs(t["url"])
        if sized:
            return _abs(sized[-1]["url"])
        return _abs(thumbs[-1]["url"])
    return _abs(e.get("thumbnail"))


def video_thumb(vid):
    return f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg"


def _int(v):
    try:
        return int(v) if v is not None else None
    except (TypeError, ValueError):
        return None


UNAVAILABLE_TITLES = {"[private video]", "[deleted video]", "private video", "deleted video"}


def is_unavailable(e):
    title = str(e.get("title") or "").strip().lower()
    return title in UNAVAILABLE_TITLES or e.get("availability") == "private"


def classify_entry(e):
    url = str(e.get("url") or e.get("webpage_url") or "")
    eid = str(e.get("id") or "")
    ie = str(e.get("ie_key") or "").lower()
    if "/shorts/" in url:
        return "video"
    if "/hashtag/" in url:
        return None
    if re.search(r"/(?:channel/UC[\w-]{22}|@[^/?#]+)(?:[/?#]|$)", url) or (
            CHANNEL_ID_RE.match(eid) and "list=" not in url):
        return "channel"
    if "list=" in url and ("/playlist" in url or ie.startswith("youtubetab")) and "watch?v=" not in url:
        return "playlist"
    if "watch?v=" in url or ie == "youtube" or VIDEO_ID_RE.match(eid):
        return "video"
    return None


def handle_of(e):
    h = e.get("uploader_id") or e.get("channel_handle")
    if isinstance(h, str) and h.startswith("@"):
        return h
    m = re.search(r"/(@[^/?#]+)", str(e.get("uploader_url") or e.get("channel_url") or ""))
    return urllib.parse.unquote(m.group(1)) if m else None


def norm_video(e, fallback_channel=None):
    url = str(e.get("url") or e.get("webpage_url") or "")
    vid = str(e.get("id") or "")
    if not VIDEO_ID_RE.match(vid):
        m = re.search(r"(?:v=|/shorts/|youtu\.be/)([A-Za-z0-9_-]{11})", url)
        if not m:
            return None
        vid = m.group(1)
    channel = e.get("channel") or e.get("uploader") or fallback_channel or ""
    return {
        "kind": "video",
        "id": vid,
        "title": e.get("title") or "Untitled",
        "channel": channel,
        "uploader": channel,                    # kept for older clients
        "channel_id": e.get("channel_id"),
        "channel_handle": handle_of(e),
        "duration": _int(e.get("duration")),
        "view_count": _int(e.get("view_count")),
        "viewers": _int(e.get("concurrent_view_count")),
        "timestamp": _int(e.get("timestamp") or e.get("release_timestamp")),
        "thumbnail": video_thumb(vid),
        "live_status": e.get("live_status"),
        "is_short": "/shorts/" in url,
        "verified": bool(e.get("channel_is_verified")),
        "description": (e.get("description") or "")[:240] or None,
    }


def norm_playlist(e):
    url = str(e.get("url") or "")
    pid = str(e.get("id") or "")
    m = re.search(r"[?&]list=([\w-]+)", url)
    if m:
        pid = m.group(1)
    if not pid:
        return None
    return {
        "kind": "playlist",
        "id": pid,
        "title": e.get("title") or "Playlist",
        "channel": e.get("channel") or e.get("uploader") or "",
        "channel_id": e.get("channel_id"),
        "channel_handle": handle_of(e),
        "thumbnail": best_thumb(e) or "",
        "video_count": _int(e.get("playlist_count") or e.get("n_entries")),
        "description": (e.get("description") or "")[:240] or None,
    }


def norm_channel(e):
    cid = str(e.get("channel_id") or e.get("id") or "")
    return {
        "kind": "channel",
        "id": cid,
        "handle": handle_of(e),
        "title": e.get("title") or e.get("channel") or "Channel",
        "thumbnail": best_thumb(e, 120) or "",
        "subscribers": _int(e.get("channel_follower_count")),
        "description": (e.get("description") or "")[:240] or None,
        "verified": bool(e.get("channel_is_verified")),
    }


def norm_entry(e, fallback_channel=None):
    if not isinstance(e, dict) or is_unavailable(e):
        return None
    kind = classify_entry(e)
    if kind == "video":
        return norm_video(e, fallback_channel)
    if kind == "playlist":
        return norm_playlist(e)
    if kind == "channel":
        return norm_channel(e)
    return None


def dedupe(items):
    seen, out = set(), []
    for it in items:
        key = (it["kind"], it["id"])
        if key in seen:
            continue
        seen.add(key)
        out.append(it)
    return out


def int_param(params, name, default, lo, hi):
    try:
        v = int(params.get(name, default))
    except (TypeError, ValueError):
        v = default
    return max(lo, min(hi, v))


# --------------------------------------------------------------------------- #
#  Endpoints  (each returns a JSON-serialisable dict / list)
# --------------------------------------------------------------------------- #
def api_ping(_p):
    return {"status": "ok", "message": "server is active", "ytdlp": ytdlp_version(),
            "cookies": bool(COOKIE_FILE), "proxy": bool(PROXY), "watch_together": True, "sign_in": bool(GOOGLE_CLIENT_ID), **ROOMS.stats()}


def api_search(p):
    q = (p.get("q") or "").strip()
    if not q:
        return {"query": "", "page": 1, "items": [], "has_more": False}

    parsed = parse_input(q)
    if parsed["type"] not in ("search", "none"):
        return {"query": q, "page": 1, "items": [], "has_more": False, "resolved": parsed}

    page = int_param(p, "page", 1, 1, 50)
    size = int_param(p, "size", 24, 1, 50)
    ftype = (p.get("type") or "all").lower()
    date = (p.get("date") or "any").lower()
    duration = (p.get("duration") or "any").lower()
    sort = (p.get("sort") or "relevance").lower()

    features, type_ = [], ftype
    search_q = q
    if ftype == "live":
        features, type_ = ["live"], "all"
    elif ftype == "short":
        type_, duration = "video", "short"
        if "short" not in q.lower():
            search_q = q + " #shorts"
    sp = build_search_params(type_, sort, date, duration, features)

    def produce():
        url = "https://www.youtube.com/results?search_query=" + urllib.parse.quote_plus(search_q)
        if sp:
            url += "&sp=" + urllib.parse.quote(sp, safe="")
        first = (page - 1) * size + 1
        info = ytdlp_extract(url, items=f"{first}-{first + size}")
        entries = info.get("entries") or []
        has_more = len(entries) > size          # we asked for size+1 to detect another page
        items = dedupe([n for n in (norm_entry(e) for e in entries[:size]) if n])
        if ftype == "short":
            items = [i for i in items if i["kind"] == "video"]
        return {"query": q, "page": page, "size": size, "type": ftype, "items": items, "has_more": has_more}

    return cached(("search", q, page, size, ftype, date, duration, sort), 600, produce)


def api_suggest(p):
    q = (p.get("q") or "").strip()
    if not q:
        return []

    def produce():
        hl = re.sub(r"[^A-Za-z-]", "", p.get("hl") or "en")[:8] or "en"
        url = ("https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&hl=" + hl +
               "&q=" + urllib.parse.quote(q))
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
        sugg = data[1] if len(data) > 1 and isinstance(data[1], list) else []
        return [s for s in sugg if isinstance(s, str)][:12]

    try:
        return cached(("suggest", q.lower(), p.get("hl")), 900, produce)
    except Exception as exc:
        if DEBUG:
            print("suggest error:", exc)
        return []


def api_refine(p):
    q = (p.get("q") or "").strip()
    if not q:
        return []
    suffixes = [" songs", " live", " playlist", " best", " new"]

    def one(suffix):
        return api_suggest({"q": q + suffix, "hl": p.get("hl")})

    def produce():
        out, seen = [], {q.lower()}
        with ThreadPoolExecutor(max_workers=len(suffixes)) as pool:
            for res in pool.map(one, suffixes):
                for s in res:
                    if s.lower() not in seen and len(s) < 60:
                        seen.add(s.lower())
                        out.append(s)
        return out[:8]

    return cached(("refine", q.lower()), 900, produce)


# ---- oEmbed (works without yt-dlp and is rarely blocked) ------------------- #
def oembed(video_id):
    url = ("https://www.youtube.com/oembed?format=json&url=" +
           urllib.parse.quote(f"https://www.youtube.com/watch?v={video_id}", safe=""))
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=6) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
        return {"id": video_id, "title": data.get("title"), "channel": data.get("author_name"),
                "channel_url": data.get("author_url"), "embeddable": True}
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):      # exists, but the owner disabled embedding
            return {"id": video_id, "embeddable": False}
        if exc.code == 404:
            return {"id": video_id, "not_found": True}
        raise


def api_oembed(p):
    vid = (p.get("id") or "").strip()
    if not VIDEO_ID_RE.match(vid):
        raise ApiError(400, "bad_id", "Invalid video id.")
    try:
        data = cached(("oembed", vid), 3600, lambda: oembed(vid))
    except Exception as exc:
        raise ApiError(502, "oembed_failed", "Could not reach YouTube oEmbed.", detail=str(exc)[:200])
    out = dict(data)
    out["kind"] = "video"
    out["thumbnail"] = video_thumb(vid)
    return out


# ---- single video ---------------------------------------------------------- #
def norm_video_info(info, vid):
    live_status = info.get("live_status")
    chapters = []
    for c in info.get("chapters") or []:
        if isinstance(c, dict) and c.get("title") is not None and c.get("start_time") is not None:
            chapters.append({"start": int(c["start_time"]), "end": _int(c.get("end_time")), "title": c["title"]})
    channel = info.get("channel") or info.get("uploader") or ""
    return {
        "kind": "video",
        "id": vid,
        "title": info.get("title") or "YouTube video",
        "description": (info.get("description") or "")[:6000],
        "channel": channel,
        "uploader": channel,
        "channel_id": info.get("channel_id"),
        "channel_handle": handle_of(info),
        "subscribers": _int(info.get("channel_follower_count")),
        "verified": bool(info.get("channel_is_verified")),
        "view_count": _int(info.get("view_count")),
        "like_count": _int(info.get("like_count")),
        "comment_count": _int(info.get("comment_count")),
        "duration": _int(info.get("duration")),
        "timestamp": _int(info.get("timestamp") or info.get("release_timestamp")),
        "upload_date": info.get("upload_date"),
        "live_status": live_status,
        "is_live": bool(info.get("is_live")) or live_status == "is_live",
        "chapters": chapters,
        "tags": (info.get("tags") or [])[:20],
        "categories": info.get("categories") or [],
        "age_limit": info.get("age_limit"),
        "availability": info.get("availability"),
        "embeddable": info.get("playable_in_embed"),
        "is_short": "/shorts/" in str(info.get("webpage_url") or ""),
        "thumbnail": video_thumb(vid),
        "source": "ytdlp",
    }


def api_video(p):
    vid = (p.get("id") or "").strip()
    if not VIDEO_ID_RE.match(vid):
        raise ApiError(400, "bad_id", "Invalid video id.")
    lite = p.get("lite") in ("1", "true")

    def full():
        info = ytdlp_extract(f"https://www.youtube.com/watch?v={vid}", flat=False)
        return norm_video_info(info, vid)

    def light():
        meta = oembed(vid)
        if meta.get("not_found"):
            raise ApiError(404, "not_found", "That video is not available on YouTube.")
        return {"kind": "video", "id": vid, "title": meta.get("title") or "YouTube video",
                "channel": meta.get("channel") or "", "uploader": meta.get("channel") or "",
                "embeddable": meta.get("embeddable"), "thumbnail": video_thumb(vid), "source": "oembed"}

    if lite:
        try:
            return cached(("video-lite", vid), 3600, light)
        except ApiError:
            raise
        except Exception:
            return {"kind": "video", "id": vid, "title": "YouTube video", "channel": "",
                    "thumbnail": video_thumb(vid), "source": "minimal"}

    key = ("video", vid)
    hit = CACHE.get(key)
    if hit:
        return hit
    try:
        data = full()
        CACHE.set(key, data, 3600)
        return data
    except ApiError as first:
        failure = first
    # yt-dlp could not read the page (bot check, rate limit ...). oEmbed usually still works,
    # so the page can still show a title + channel while the IFrame player does the real work.
    try:
        data = light()
        data["warning"] = failure.code
        CACHE.set(key, data, 300)
        return data
    except ApiError as gone:
        raise gone                      # oEmbed says 404: the video really is gone
    except Exception:
        return {"kind": "video", "id": vid, "title": "YouTube video", "channel": "",
                "thumbnail": video_thumb(vid), "source": "minimal", "warning": failure.code}


# ---- playlists / mixes / albums ------------------------------------------- #
def playlist_url(list_id, seed=None):
    """Canonical URL yt-dlp understands for a playlist id (incl. auto-generated mixes)."""
    if list_id in ("LL", "WL", "LM") :
        raise ApiError(403, "private", "Liked videos and Watch later are private to a signed-in account.",
                       hint="Make a normal playlist public or unlisted and paste that instead.")
    if re.fullmatch(r"RD[A-Za-z0-9_-]{11}", list_id):          # personal mix of one video
        return f"https://www.youtube.com/watch?v={seed or list_id[2:]}&list={list_id}"
    return f"https://www.youtube.com/playlist?list={list_id}"


def api_playlist(p):
    raw = (p.get("url") or p.get("q") or "").strip()
    list_id = (p.get("list") or "").strip()
    seed = (p.get("v") or "").strip() or None
    if not list_id and raw:
        m = re.search(r"[?&]list=([\w-]+)", raw)
        list_id = m.group(1) if m else (raw if BARE_PLAYLIST_RE.match(raw) else "")
        if not seed:
            parsed = parse_input(raw)
            seed = parsed.get("id") if parsed.get("type") == "video" else None
    if not re.fullmatch(r"[\w-]{2,80}", list_id or ""):
        raise ApiError(400, "bad_list", "That does not look like a YouTube playlist link.")
    if seed and not VIDEO_ID_RE.match(seed):
        seed = None
    start = int_param(p, "start", 1, 1, 100000)
    limit = int_param(p, "limit", 100, 1, 200)
    url = playlist_url(list_id, seed)
    is_mix = list_id.startswith("RD")

    def produce():
        try:
            info = ytdlp_extract(url, items=f"{start}-{start + limit}")
        except ApiError as exc:
            # some mixes / radios only resolve through the playlist page
            if is_mix and "watch?v=" in url:
                info = ytdlp_extract(f"https://www.youtube.com/playlist?list={list_id}", items=f"{start}-{start + limit}")
            else:
                raise exc
        entries = info.get("entries") or []
        owner = info.get("channel") or info.get("uploader") or ""
        has_more = len(entries) > limit         # we asked for limit+1 to detect another page
        page_entries = entries[:limit]
        items = [i for i in (norm_entry(e, owner) for e in page_entries) if i and i["kind"] == "video"]
        skipped = len([e for e in page_entries if isinstance(e, dict) and is_unavailable(e)])
        total = _int(info.get("playlist_count")) or _int(info.get("n_entries"))
        thumb = best_thumb(info, 400) or (items[0]["thumbnail"] if items else "")
        return {
            "kind": "playlist", "id": list_id, "title": info.get("title") or "YouTube playlist",
            "channel": owner, "channel_id": info.get("channel_id"), "channel_handle": handle_of(info),
            "description": (info.get("description") or "")[:1000], "thumbnail": thumb,
            "count": total, "items": dedupe(items), "start": start,
            "next_start": start + limit if has_more else None, "has_more": has_more,
            "skipped": skipped, "is_mix": is_mix,
        }

    return cached(("playlist", list_id, seed if is_mix else None, start, limit), 600, produce)


# ---- channels -------------------------------------------------------------- #
CHANNEL_REF_RE = re.compile(r"^(?:@[\w.\-·%]{2,80}|UC[\w-]{22}|(?:c|user|channel)/[^/?#\s]{1,80})$")


def channel_base(ref):
    ref = urllib.parse.unquote(ref or "").strip()
    if not CHANNEL_REF_RE.match(ref):
        raise ApiError(400, "bad_channel", "That does not look like a YouTube channel.")
    if ref.startswith("@"):
        return "https://www.youtube.com/" + urllib.parse.quote(ref, safe="@")
    if ref.startswith("UC"):
        return "https://www.youtube.com/channel/" + ref
    return "https://www.youtube.com/" + urllib.parse.quote(ref, safe="/")


def channel_art(info):
    """Return (avatar_url, banner_url) from yt-dlp's channel thumbnails list."""
    avatar = banner = None
    best_banner_w = 0
    for t in info.get("thumbnails") or []:
        url, w, h = _abs(t.get("url")), t.get("width") or 0, t.get("height") or 0
        if not url:
            continue
        tid = str(t.get("id") or "")
        if tid == "avatar_uncropped":
            avatar = re.sub(r"=s0$", "=s176-c-k-c0x00ffffff-no-rj", url)
        elif w and h and w / h >= 3 and w > best_banner_w:
            banner, best_banner_w = url, w
        elif w and h and w == h and not avatar:
            avatar = url
    if not avatar:
        for t in info.get("thumbnails") or []:
            u = _abs(t.get("url"))
            if u and "ggpht" in u and (t.get("width") or 0) <= 400 and (t.get("width") == t.get("height")):
                avatar = u
                break
    return avatar, banner


def api_channel(p):
    base = channel_base(p.get("ref") or p.get("url") or "")
    tab = CHANNEL_TABS.get((p.get("tab") or "videos").lower(), "videos")
    start = int_param(p, "start", 1, 1, 100000)
    limit = int_param(p, "limit", 30, 1, 100)

    def produce():
        try:
            info = ytdlp_extract(f"{base}/{tab}", items=f"{start}-{start + limit}")
        except ApiError as exc:
            # a missing tab ("This channel does not have a shorts tab") is not an error
            if exc.detail and "does not have a" in exc.detail.lower():
                return {"kind": "channel", "ref": p.get("ref"), "tab": tab, "items": [], "has_more": False,
                        "empty": True, "title": None}
            raise
        entries = info.get("entries") or []
        owner = info.get("channel") or info.get("uploader") or ""
        has_more = len(entries) > limit
        items = dedupe([n for n in (norm_entry(e, owner) for e in entries[:limit]) if n and n["kind"] in ("video", "playlist")])
        avatar, banner = channel_art(info)
        return {
            "kind": "channel", "tab": tab, "id": info.get("channel_id") or info.get("id"),
            "handle": handle_of(info), "title": info.get("channel") or info.get("uploader") or re.sub(r" - (Videos|Shorts|Live|Playlists)$", "", info.get("title") or ""),
            "description": (info.get("description") or "")[:2000], "avatar": avatar, "banner": banner,
            "subscribers": _int(info.get("channel_follower_count")),
            "verified": bool(info.get("channel_is_verified")),
            "items": items, "start": start, "next_start": start + limit if has_more else None,
            "has_more": has_more,
        }

    return cached(("channel", base, tab, start, limit), 600, produce)


# ---- related / up next ------------------------------------------------------ #
VARIANT_RE = re.compile(
    r"\b(?:remix(?:es)?|cover|karaoke|instrumental|slowed|reverb|8d|nightcore|extended|sped[\s-]?up|"
    r"speed[\s-]?up|reprise|mashup|loop|1\s?hour|10\s?hours?)\b", re.I)


def is_variant(title):
    return bool(title and VARIANT_RE.search(title))


def api_related(p):
    vid = (p.get("id") or "").strip()
    title = p.get("title") or ""
    uploader = p.get("uploader") or ""
    limit = int_param(p, "limit", 15, 1, 30)
    if vid and not VIDEO_ID_RE.match(vid):
        vid = ""
    seed_is_variant = is_variant(title)

    def produce():
        seen = {vid} if vid else set()

        def keep(items):
            out = []
            for it in items:
                if it["kind"] != "video" or it["id"] in seen:
                    continue
                if not seed_is_variant and is_variant(it["title"]):
                    continue
                seen.add(it["id"])
                out.append(it)
            return out

        if vid:
            for url in (f"https://www.youtube.com/watch?v={vid}&list=RD{vid}",
                        f"https://www.youtube.com/playlist?list=RDAMVM{vid}"):
                try:
                    info = ytdlp_extract(url, items=f"1-{limit + 6}")
                    items = keep([n for n in (norm_entry(e) for e in info.get("entries") or []) if n])
                    if len(items) >= 3:
                        return {"items": items[:limit], "source": "mix", "seed": vid}
                except ApiError as exc:
                    if exc.code in ("bot_check", "rate_limited"):
                        break
                except Exception:
                    pass

        # fallback: search by artist + title, scored for relevance
        queries = []
        if title and uploader:
            queries += [f"{title} {uploader}", f"{uploader} songs"]
        elif title:
            queries += [title]
        elif uploader:
            queries += [uploader]
        if not queries:
            queries = ["top hindi songs"]

        title_tokens = set(re.findall(r"\w+", title.lower()))
        scored = []
        for q in queries[:2]:
            try:
                info = ytdlp_extract(
                    "https://www.youtube.com/results?search_query=" + urllib.parse.quote_plus(q) +
                    "&sp=" + urllib.parse.quote(build_search_params("video"), safe=""),
                    items="1-16")
            except ApiError:
                continue
            for rank, e in enumerate(info.get("entries") or []):
                n = norm_entry(e)
                if not n or n["kind"] != "video":
                    continue
                score = max(0.0, 2.0 - rank * 0.1)
                if uploader and uploader.lower() in (n["channel"] or "").lower():
                    score += 5.0
                if title_tokens:
                    et = set(re.findall(r"\w+", n["title"].lower()))
                    score += 3.0 * len(title_tokens & et) / len(title_tokens)
                scored.append((score, n))
        scored.sort(key=lambda x: x[0], reverse=True)
        items = keep([n for _, n in scored])
        return {"items": items[:limit], "source": "search", "seed": vid or None}

    return cached(("related", vid, title, uploader, limit), 1800, produce)


# ---- comments --------------------------------------------------------------- #
def api_comments(p):
    vid = (p.get("id") or "").strip()
    if not VIDEO_ID_RE.match(vid):
        raise ApiError(400, "bad_id", "Invalid video id.")
    sort = "new" if (p.get("sort") or "top") == "new" else "top"
    limit = int_param(p, "limit", 20, 1, 50)

    def produce():
        info = ytdlp_extract(f"https://www.youtube.com/watch?v={vid}", flat=False,
                             comments={"limit": limit, "sort": sort})
        out = []
        for c in info.get("comments") or []:
            if not isinstance(c, dict) or c.get("parent") not in (None, "root") or not c.get("text"):
                continue
            out.append({
                "id": c.get("id"), "text": c.get("text"), "author": c.get("author") or "",
                "author_id": c.get("author_id"), "author_thumbnail": _abs(c.get("author_thumbnail")),
                "like_count": _int(c.get("like_count")), "timestamp": _int(c.get("timestamp")),
                "is_pinned": bool(c.get("is_pinned")), "is_hearted": bool(c.get("is_favorited")),
                "by_uploader": bool(c.get("author_is_uploader")),
            })
        return {"id": vid, "sort": sort, "count": _int(info.get("comment_count")), "items": out[:limit]}

    return cached(("comments", vid, sort, limit), 600, produce)


# ---- resolve (clips etc.) --------------------------------------------------- #
def resolve_clip(clip_id):
    url = "https://www.youtube.com/clip/" + urllib.parse.quote(clip_id, safe="")
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9",
                                               "Cookie": "SOCS=CAI; CONSENT=YES+1"})
    with urllib.request.urlopen(req, timeout=10) as resp:
        html = resp.read(3_000_000).decode("utf-8", errors="ignore")
    vid = re.search(r'"videoId":"([A-Za-z0-9_-]{11})"', html)
    if not vid:
        raise ApiError(404, "clip_unresolved", "Could not work out which video this clip belongs to.")
    s = re.search(r'"startTimeMs":"(\d+)"', html)
    e = re.search(r'"endTimeMs":"(\d+)"', html)
    return {"type": "video", "id": vid.group(1), "start": int(s.group(1)) // 1000 if s else None,
            "end": -(-int(e.group(1)) // 1000) if e else None, "from_clip": True}


def api_resolve(p):
    parsed = parse_input(p.get("q") or p.get("url") or "")
    if parsed["type"] == "clip":
        try:
            return cached(("clip", parsed["id"]), 3600, lambda: resolve_clip(parsed["id"]))
        except ApiError:
            raise
        except Exception as exc:
            raise ApiError(502, "clip_unresolved", "Could not open this clip.", detail=str(exc)[:200])
    return parsed


GOOGLE_CLIENT_ID = os.environ.get("GOOGLE_CLIENT_ID", "").strip()
FEEDS = feed_mod.FeedService()


def api_auth_config(_p):
    """Public OAuth client id for "Sign in with Google" (a client id is not a secret). Empty = sign-in not set up."""
    return {"google_client_id": GOOGLE_CLIENT_ID, "enabled": bool(GOOGLE_CLIENT_ID)}


def api_feed(p):
    """Latest uploads for a list of channel ids (public RSS, no API quota): ?channels=UCxxx,UCyyy."""
    ids = [c for c in (p.get("channels") or "").split(",") if c]
    if not ids:
        raise ApiError(400, "no_channels", "Pass ?channels= with comma-separated channel ids.")
    return FEEDS.latest(ids, limit=int_param(p, "limit", 120, 1, 300), per_channel=int_param(p, "per", 6, 1, 15))


def api_room_ice(_p):
    """STUN/TURN servers for voice, video and screen sharing (see backend/ice.py)."""
    return ice_mod.ice_servers()


ROUTES = {
    "/api/room/ice": api_room_ice,
    "/api/auth/config": api_auth_config, "/api/feed": api_feed,
    "/api/ping": api_ping, "/api/health": api_ping, "/api/search": api_search,
    "/api/suggest": api_suggest, "/api/refine": api_refine, "/api/video": api_video,
    "/api/playlist": api_playlist, "/api/channel": api_channel, "/api/related": api_related,
    "/api/comments": api_comments, "/api/resolve": api_resolve, "/api/oembed": api_oembed,
    "/api/room/info": lambda p: ROOMS.info(p),
    "/api/room/time": lambda _p: {"now": rooms_mod.now_ms()},
}

# Watch Together: in-memory rooms, shared by every request thread
ROOMS = rooms_mod.RoomManager()

POST_ROUTES = {
    "/api/room/create": lambda b: ROOMS.create(b),
    "/api/room/join": lambda b: ROOMS.join(b),
    "/api/room/event": lambda b: ROOMS.event(b),
    "/api/room/leave": lambda b: ROOMS.leave(b),
}


# --------------------------------------------------------------------------- #
#  HTTP layer
# --------------------------------------------------------------------------- #
class Handler(http.server.SimpleHTTPRequestHandler):
    server_version = "YTPlayer/2.0"
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
        ".svg": "image/svg+xml", ".json": "application/json", ".html": "text/html",
        ".webmanifest": "application/manifest+json", ".png": "image/png", "": "application/octet-stream",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=FRONTEND_DIR, **kwargs)

    # -- headers shared by every response -------------------------------------
    def end_headers(self):
        # YouTube embeds need to know which page is embedding them (error 153 otherwise)
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        if not getattr(self, "path", "").startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "86400")
        self.end_headers()

    def do_HEAD(self):
        path = urllib.parse.urlsplit(self.path).path
        if path.startswith("/api/"):
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            return
        self._static(head=True)

    def do_GET(self):
        parts = urllib.parse.urlsplit(self.path)
        if parts.path.rstrip("/") == "/api/room/stream":
            self._room_stream(parts)
        elif parts.path.startswith("/api/"):
            self._api(parts)
        else:
            self._static()

    def do_POST(self):
        parts = urllib.parse.urlsplit(self.path)
        handler = POST_ROUTES.get(parts.path.rstrip("/"))
        if handler is None:
            self._json({"error": "Unknown endpoint", "code": "not_found"}, 404)
            return
        try:
            body = self._read_json()
            self._json(handler(body))
        except (ApiError, RoomError) as exc:
            self._json(exc.payload(), exc.status)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:
            print(f"[error] POST {parts.path}: {type(exc).__name__}: {exc}")
            self._json({"error": "Internal server error", "code": "internal"}, 500)

    def _read_json(self):
        """JSON body, sent as text/plain by the browser so that no CORS preflight is needed."""
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return {}
        if length > rooms_mod.MAX_BODY:
            raise ApiError(413, "too_large", "Request body is too large.")
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise ApiError(400, "bad_json", "Request body is not valid JSON.")
        if not isinstance(data, dict):
            raise ApiError(400, "bad_json", "Request body must be a JSON object.")
        return data

    # -- Server-Sent Events: live room updates ---------------------------------------
    def _room_stream(self, parts):
        params = {k: v[0] for k, v in urllib.parse.parse_qs(parts.query).items()}
        try:
            room, member, q, snapshot = ROOMS.open_stream(params)
        except RoomError as exc:
            self._json(exc.payload(), exc.status)
            return
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache, no-transform")
            self.send_header("X-Accel-Buffering", "no")          # tell nginx-style proxies not to buffer
            self.send_header("Connection", "close")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(b"retry: 2000\n\n" + rooms_mod.sse_frame("snapshot", snapshot))
            self.wfile.flush()
            while True:
                try:
                    item = q.get(timeout=12)
                except queue_mod.Empty:
                    self.wfile.write(b": ping\n\n")                 # keeps proxies from closing an idle stream
                    self.wfile.flush()
                    continue
                if item is None:                                    # kicked / room closed
                    break
                self.wfile.write(rooms_mod.sse_frame(*item))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass
        finally:
            room.detach(member.mid, q)
            self.close_connection = True

    # -- static files with SPA fallback ---------------------------------------
    def _static(self, head=False):
        parts = urllib.parse.urlsplit(self.path)
        fs_path = self.translate_path(parts.path)
        if not os.path.exists(fs_path) and not os.path.splitext(parts.path)[1]:
            self.path = "/index.html"       # /watch?v=..., /@handle/videos, /results?... -> app
        try:
            if head:
                super().do_HEAD()
            else:
                super().do_GET()
        except (BrokenPipeError, ConnectionResetError):
            pass

    # -- JSON API -----------------------------------------------------------------
    def _api(self, parts):
        handler = ROUTES.get(parts.path.rstrip("/") or "/")
        started = time.time()
        if handler is None:
            self._json({"error": "Unknown endpoint", "code": "not_found"}, 404)
            return
        params = {k: v[0] for k, v in urllib.parse.parse_qs(parts.query, keep_blank_values=True).items()}
        try:
            self._json(handler(params))
        except (ApiError, RoomError) as exc:
            self._json(exc.payload(), exc.status)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:  # never leak a traceback to the client, never kill the thread
            print(f"[error] {parts.path}: {type(exc).__name__}: {exc}")
            self._json({"error": "Internal server error", "code": "internal"}, 500)
        finally:
            if DEBUG:
                print(f"[api] {parts.path}?{parts.query[:100]}  {time.time() - started:.2f}s")

    def _json(self, data, status=200):
        body = json.dumps(data, ensure_ascii=False, default=str).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, fmt, *args):  # keep the console quiet unless YT_DEBUG=1
        if DEBUG:
            super().log_message(fmt, *args)


class ThreadedServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    """One thread per request: a slow playlist can no longer freeze /api/ping & friends."""
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64


def main():
    server = ThreadedServer(("", PORT), Handler)
    print(f"YouTube Custom Player running at http://localhost:{PORT}")
    print(f"  yt-dlp: {ytdlp_version() or 'NOT INSTALLED (pip install -U yt-dlp)'}"
          f"{'  cookies: on' if COOKIE_FILE else ''}{'  proxy: on' if PROXY else ''}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServer stopped.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
