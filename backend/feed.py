"""Subscriptions feed: the latest uploads of many channels, merged, newest first.

YouTube still publishes a public Atom/RSS feed for every channel. Reading it costs no Data-API quota,
needs no key and no login, so the signed-in "Subscriptions" page can show hundreds of channels cheaply:
the browser only needs the list of channel ids (from the user's own Google sign-in) and asks us for the
videos. We never see or store any Google credentials.
"""
import re
import threading
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor

CHANNEL_ID_RE = re.compile(r"^UC[A-Za-z0-9_-]{22}$")
FEED_URL = "https://www.youtube.com/feeds/videos.xml?channel_id={}"
MAX_CHANNELS_PER_REQUEST = 60
CACHE_SECONDS = 600
FETCH_TIMEOUT = 8
WORKERS = 8
UA = "Mozilla/5.0 (compatible; TubeFeed/1.0)"

NS = {
    "a": "http://www.w3.org/2005/Atom",
    "yt": "http://www.youtube.com/xml/schemas/2015",
    "m": "http://search.yahoo.com/mrss/",
}
_VID = re.compile(r"^[A-Za-z0-9_-]{11}$")


def fetch_feed_xml(channel_id):
    """Network hop, replaceable in tests."""
    req = urllib.request.Request(FEED_URL.format(channel_id), headers={"User-Agent": UA, "Accept": "application/atom+xml"})
    with urllib.request.urlopen(req, timeout=FETCH_TIMEOUT) as res:
        return res.read(2_000_000)


def _text(el, path):
    node = el.find(path, NS)
    return (node.text or "").strip() if node is not None and node.text else ""


def _to_epoch(iso):
    """'2025-03-04T10:11:12+00:00' -> seconds (no external deps; None when unparseable)."""
    m = re.match(r"^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(Z|[+-]\d\d:\d\d)?$", iso or "")
    if not m:
        return None
    y, mo, d, hh, mi, ss = (int(x) for x in m.groups()[:6])
    tz = m.group(7) or "Z"
    import calendar
    t = calendar.timegm((y, mo, d, hh, mi, ss))
    if tz != "Z":
        sign = 1 if tz[0] == "+" else -1
        t -= sign * (int(tz[1:3]) * 3600 + int(tz[4:6]) * 60)
    return t


def parse_feed(xml_bytes, channel_id):
    """Atom document -> list of normalised video dicts (same keys the rest of the app uses)."""
    root = ET.fromstring(xml_bytes)
    channel_name = _text(root, "a:author/a:name") or _text(root, "a:title")
    out = []
    for e in root.findall("a:entry", NS):
        vid = _text(e, "yt:videoId")
        if not _VID.match(vid):
            continue
        thumb = e.find("m:group/m:thumbnail", NS)
        stats = e.find("m:group/m:community/m:statistics", NS)
        views = None
        if stats is not None:
            try:
                views = int(stats.get("views"))
            except (TypeError, ValueError):
                views = None
        out.append({
            "kind": "video",
            "id": vid,
            "title": _text(e, "a:title") or "Untitled",
            "channel": _text(e, "a:author/a:name") or channel_name,
            "uploader": _text(e, "a:author/a:name") or channel_name,
            "channel_id": channel_id,
            "thumbnail": f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg",
            "view_count": views,
            "timestamp": _to_epoch(_text(e, "a:published")),
        })
    return out


class FeedService:
    def __init__(self, fetch=None):
        self._fetch = fetch or fetch_feed_xml
        self._cache = {}
        self._lock = threading.Lock()

    def set_fetch(self, fetch):
        self._fetch = fetch
        with self._lock:
            self._cache.clear()

    def _one(self, channel_id):
        now = time.time()
        with self._lock:
            hit = self._cache.get(channel_id)
            if hit and hit[0] > now:
                return hit[1]
        try:
            videos = parse_feed(self._fetch(channel_id), channel_id)
        except (urllib.error.URLError, OSError, ET.ParseError, ValueError):
            return None                                   # one broken channel must not break the page
        with self._lock:
            if len(self._cache) > 5000:
                self._cache.clear()
            self._cache[channel_id] = (now + CACHE_SECONDS, videos)
        return videos

    def latest(self, channel_ids, limit=120, per_channel=6):
        seen, ids = set(), []
        for c in channel_ids:
            c = (c or "").strip()
            if CHANNEL_ID_RE.match(c) and c not in seen:
                seen.add(c)
                ids.append(c)
        ids = ids[:MAX_CHANNELS_PER_REQUEST]
        items, failed = [], 0
        if ids:
            with ThreadPoolExecutor(max_workers=min(WORKERS, len(ids))) as pool:
                for videos in pool.map(self._one, ids):
                    if videos is None:
                        failed += 1
                    else:
                        items.extend(videos[:per_channel])
        items.sort(key=lambda v: v.get("timestamp") or 0, reverse=True)
        return {"items": items[:limit], "channels": len(ids), "failed": failed}
