"""
A stand-in for ``yt_dlp`` used by the tests and by ``dev_mock_server.py``.

It returns dictionaries shaped like the *real* yt-dlp flat-extraction output
(see yt_dlp/extractor/youtube/_tab.py: _extract_video, _extract_channel_renderer,
_extract_lockup_view_model) so the server's normalisation code is exercised
against realistic data without needing network access to YouTube.
"""
import re
import sys
import time
import types
import urllib.parse

CALLS = []          # every (url, opts) pair seen, for assertions
DELAY = {"seconds": 0.0}


def vid(n):
    return ("vid%08d" % n)[:11].ljust(11, "x")


def video_entry(n, title=None, short=False, live=None, duration=215, channel="Test Channel"):
    v = vid(n)
    return {
        "_type": "url", "ie_key": "Youtube", "id": v,
        "url": f"https://www.youtube.com/{'shorts/' if short else 'watch?v='}{v}",
        "title": title or f"Test video {n}", "description": f"Snippet for video {n}",
        "duration": None if live == "is_live" else duration,
        "channel_id": "UC" + "a" * 22, "channel": channel,
        "channel_url": "https://www.youtube.com/channel/UC" + "a" * 22,
        "uploader": channel, "uploader_id": "@testchannel",
        "uploader_url": "https://www.youtube.com/@testchannel",
        "thumbnails": [{"url": f"https://i.ytimg.com/vi/{v}/hq720.jpg", "width": 686, "height": 386}],
        "timestamp": 1_700_000_000 - n * 86400, "view_count": 1000 * n + 7,
        "live_status": live, "availability": None, "channel_is_verified": True,
    }


def playlist_entry(pid="PLtest0000000000000000000000000001", title="Great playlist"):
    return {
        "_type": "url", "ie_key": "YoutubeTab", "id": pid,
        "url": f"https://www.youtube.com/playlist?list={pid}", "title": title,
        "thumbnails": [{"url": "https://i.ytimg.com/vi/vid00000001/hqdefault.jpg", "width": 480, "height": 270}],
        "channel": "Test Channel", "channel_id": "UC" + "a" * 22, "uploader_id": "@testchannel",
    }


def channel_entry():
    cid = "UC" + "a" * 22
    return {
        "_type": "url", "ie_key": "YoutubeTab", "id": cid, "url": f"https://www.youtube.com/channel/{cid}",
        "channel": "Test Channel", "uploader": "Test Channel", "channel_id": cid, "title": "Test Channel",
        "uploader_id": "@testchannel", "channel_follower_count": 1_230_000, "channel_is_verified": True,
        "thumbnails": [{"url": "//yt3.ggpht.com/avatar=s88-c-k", "width": 88, "height": 88}],
        "description": "A channel about tests.",
    }


def search_results():
    return [
        video_entry(1), video_entry(2, title="Some Remix (Official)"), playlist_entry(), channel_entry(),
        video_entry(3, short=True, duration=30), video_entry(4, live="is_live"), video_entry(5),
        {"_type": "url", "ie_key": "YoutubeTab", "id": "x", "url": "https://www.youtube.com/hashtag/foo", "title": "#foo"},
    ] + [video_entry(n) for n in range(6, 40)]


def full_video_info(video_id):
    return {
        "id": video_id, "title": "The full video", "description": "Hello\n0:00 Intro\n1:00 Middle\n2:00 End",
        "channel": "Test Channel", "channel_id": "UC" + "a" * 22, "uploader_id": "@testchannel",
        "channel_follower_count": 5000, "view_count": 123456, "like_count": 999, "comment_count": 42,
        "duration": 300, "timestamp": 1_700_000_000, "upload_date": "20231114", "live_status": "not_live",
        "is_live": False, "playable_in_embed": True, "tags": ["a", "b"], "categories": ["Music"],
        "webpage_url": f"https://www.youtube.com/watch?v={video_id}",
        "chapters": [{"start_time": 0, "end_time": 60, "title": "Intro"},
                     {"start_time": 60, "end_time": 120, "title": "Middle"}],
    }


class FakeYoutubeDL:
    def __init__(self, opts=None):
        self.opts = opts or {}

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    @staticmethod
    def _slice(entries, spec):
        if not spec:
            return entries
        a, _, b = str(spec).partition("-")
        a = int(a)
        b = int(b) if b else len(entries)
        return entries[a - 1:b]

    def extract_info(self, url, download=False):
        CALLS.append((url, dict(self.opts)))
        if DELAY["seconds"]:
            time.sleep(DELAY["seconds"])
        items = self.opts.get("playlist_items")

        if "FAIL_BOT" in url:
            raise Exception("ERROR: [youtube] abc: Sign in to confirm you’re not a bot. Use --cookies")
        if "FAIL_PRIVATE" in url:
            raise Exception("ERROR: [youtube:tab] The playlist does not exist or is private")
        if "results?search_query=" in url:
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)["search_query"][0]
            entries = search_results() if q != "nothing" else []
            return {"id": q, "title": q, "_type": "playlist", "entries": iter(self._slice(entries, items))
                    if self.opts.get("lazy_playlist") else self._slice(entries, items)}
        m = re.search(r"watch\?v=([\w-]{11})&list=(RD[\w-]+)", url)
        if m:
            seed = m.group(1)
            entries = [video_entry(100)] + [video_entry(n, title=("Edited remix" if n == 105 else None)) for n in range(101, 125)]
            entries[0]["id"] = seed
            return {"id": m.group(2), "title": "Mix - Test", "_type": "playlist",
                    "entries": self._slice(entries, items)}
        if "playlist?list=" in url:
            lid = re.search(r"list=([\w-]+)", url).group(1)
            entries = [video_entry(n) for n in range(1, 151)]
            entries[2]["title"] = "[Private video]"
            entries[3]["title"] = "[Deleted video]"
            return {"id": lid, "title": "Great playlist", "_type": "playlist", "channel": "Test Channel",
                    "channel_id": "UC" + "a" * 22, "uploader_id": "@testchannel", "playlist_count": 150,
                    "thumbnails": [{"url": "https://i.ytimg.com/vi/vid00000001/hqdefault.jpg", "width": 480, "height": 270}],
                    "entries": self._slice(entries, items)}
        m = re.search(r"youtube\.com/(@[^/]+|channel/UC[\w-]{22}|c/[^/]+|user/[^/]+)/(videos|shorts|streams|playlists)", url)
        if m:
            tab = m.group(2)
            if "nostreams" in url:
                raise Exception("ERROR: [youtube:tab] This channel does not have a streams tab")
            if tab == "playlists":
                entries = [playlist_entry(f"PLtest00000000000000000000000000{n:02d}", f"List {n}") for n in range(1, 8)]
            elif tab == "shorts":
                entries = [video_entry(n, short=True, duration=None) for n in range(1, 40)]
            else:
                entries = [video_entry(n) for n in range(1, 70)]
            return {"id": "UC" + "a" * 22, "_type": "playlist", "title": f"Test Channel - {tab.title()}",
                    "channel": "Test Channel", "channel_id": "UC" + "a" * 22, "uploader_id": "@testchannel",
                    "channel_follower_count": 1_230_000, "description": "About the test channel",
                    "thumbnails": [
                        {"url": "https://yt3.googleusercontent.com/banner=w1060-fcrop64=1,00005a57ffffa5a8-k-c0xffffffff-no-nd-rj", "width": 1060, "height": 175, "id": "0"},
                        {"url": "https://yt3.googleusercontent.com/banner=w2560-fcrop64=1,00005a57ffffa5a8-k-c0xffffffff-no-nd-rj", "width": 2560, "height": 424, "id": "1"},
                        {"url": "https://yt3.googleusercontent.com/avatar=s88-c-k-c0x00ffffff-no-rj", "width": 88, "height": 88, "id": "2"},
                        {"url": "https://yt3.googleusercontent.com/avatar=s0", "id": "avatar_uncropped"},
                    ],
                    "entries": self._slice(entries, items)}
        m = re.search(r"watch\?v=([\w-]{11})", url)
        if m:
            info = full_video_info(m.group(1))
            if self.opts.get("getcomments"):
                info["comments"] = [
                    {"id": "c1", "parent": "root", "text": "First!", "author": "Ann", "like_count": 5, "timestamp": 1_700_000_100},
                    {"id": "c2", "parent": "c1", "text": "reply", "author": "Bob"},
                    {"id": "c3", "parent": "root", "text": "Pinned one", "author": "Cat", "is_pinned": True},
                ]
            return info
        raise Exception(f"ERROR: Unsupported URL: {url}")


def install():
    """Register the fake as the ``yt_dlp`` module (and return it)."""
    mod = types.ModuleType("yt_dlp")
    mod.YoutubeDL = FakeYoutubeDL
    mod.version = types.SimpleNamespace(__version__="fake-2026.01.01")
    sys.modules["yt_dlp"] = mod
    return mod
