"""
Backend tests - run from the project root or the backend folder:

    python -m unittest discover -s backend/tests -v

They use a fake yt-dlp (fake_ytdlp.py), so they need no network access.
"""
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))

import fake_ytdlp  # noqa: E402

fake_ytdlp.install()
import server  # noqa: E402


class SearchParamsTests(unittest.TestCase):
    """The sp values below are the ones youtube.com itself puts in its filter URLs."""

    def test_known_values(self):
        b = server.build_search_params
        self.assertEqual(b("video"), "EgIQAQ==")
        self.assertEqual(b("channel"), "EgIQAg==")
        self.assertEqual(b("playlist"), "EgIQAw==")
        self.assertEqual(b(features=["live"]), "EgJAAQ==")
        self.assertEqual(b(features=["4k"]), "EgJwAQ==")
        self.assertEqual(b(features=["hd"]), "EgIgAQ==")
        self.assertEqual(b(date="hour"), "EgIIAQ==")
        self.assertEqual(b(date="year"), "EgIIBQ==")
        self.assertEqual(b(duration="short"), "EgIYAQ==")
        self.assertEqual(b(duration="long"), "EgIYAg==")
        self.assertEqual(b(duration="medium"), "EgIYAw==")
        self.assertEqual(b(sort="date"), "CAI=")
        self.assertEqual(b(sort="views"), "CAM=")
        self.assertEqual(b(sort="rating"), "CAE=")
        self.assertEqual(b("video", sort="date"), "CAISAhAB")

    def test_no_filter(self):
        self.assertIsNone(server.build_search_params())
        self.assertIsNone(server.build_search_params("all", "relevance", "any", "any", []))


class ParseInputTests(unittest.TestCase):
    def test_shared_cases(self):
        with open(os.path.join(HERE, "parse_cases.json"), encoding="utf-8") as fh:
            cases = json.load(fh)
        for case in cases:
            got = server.parse_input(case["in"])
            for key, want in case["out"].items():
                self.assertEqual(got.get(key), want, f"{case['in']!r}: {key} -> {got}")

    def test_timestamps(self):
        t = server.parse_timestamp
        self.assertEqual(t("90"), 90)
        self.assertEqual(t("90s"), 90)
        self.assertEqual(t("1m30s"), 90)
        self.assertEqual(t("1h2m3s"), 3723)
        self.assertEqual(t("1:30"), 90)
        self.assertEqual(t("1:02:03"), 3723)
        self.assertIsNone(t("abc"))
        self.assertIsNone(t(""))


class ApiTests(unittest.TestCase):
    def setUp(self):
        server.CACHE._data.clear()
        fake_ytdlp.CALLS.clear()
        fake_ytdlp.DELAY["seconds"] = 0

    def test_search_mixed_results(self):
        out = server.api_search({"q": "test"})
        kinds = [i["kind"] for i in out["items"]]
        self.assertIn("video", kinds)
        self.assertIn("playlist", kinds)
        self.assertIn("channel", kinds)
        self.assertNotIn(None, kinds)
        shorts = [i for i in out["items"] if i["kind"] == "video" and i["is_short"]]
        self.assertEqual(len(shorts), 1)
        live = [i for i in out["items"] if i.get("live_status") == "is_live"]
        self.assertEqual(len(live), 1)
        self.assertTrue(out["has_more"])
        self.assertLessEqual(len(out["items"]), 24)
        ch = next(i for i in out["items"] if i["kind"] == "channel")
        self.assertTrue(ch["thumbnail"].startswith("https://"))      # '//yt3...' made absolute
        self.assertEqual(ch["handle"], "@testchannel")
        # hashtags are dropped, ids de-duplicated
        ids = [(i["kind"], i["id"]) for i in out["items"]]
        self.assertEqual(len(ids), len(set(ids)))

    def test_search_filters_reach_ytdlp(self):
        server.api_search({"q": "cats", "type": "playlist", "sort": "date"})
        url, opts = fake_ytdlp.CALLS[-1]
        self.assertIn("search_query=cats", url)
        self.assertIn("sp=", url)
        self.assertEqual(opts["playlist_items"], "1-25")
        self.assertTrue(opts["lazy_playlist"])
        server.api_search({"q": "cats", "type": "live"})
        self.assertIn("sp=EgJAAQ%3D%3D", fake_ytdlp.CALLS[-1][0])

    def test_search_paging(self):
        server.api_search({"q": "paged", "page": "3", "size": "10"})
        self.assertEqual(fake_ytdlp.CALLS[-1][1]["playlist_items"], "21-31")

    def test_search_of_url_returns_resolution_not_a_search(self):
        out = server.api_search({"q": "https://youtu.be/dQw4w9WgXcQ"})
        self.assertEqual(out["resolved"]["type"], "video")
        self.assertEqual(out["items"], [])
        self.assertEqual(fake_ytdlp.CALLS, [])

    def test_search_empty(self):
        self.assertEqual(server.api_search({"q": "nothing"})["items"], [])

    def test_playlist_skips_private_and_paginates(self):
        out = server.api_playlist({"url": "https://www.youtube.com/playlist?list=PLabcdefghijklmnopqrstuvwxyz012345"})
        self.assertEqual(out["kind"], "playlist")
        self.assertEqual(out["count"], 150)
        self.assertEqual(out["skipped"], 2)
        self.assertEqual(len(out["items"]), 98)               # 100 minus private + deleted
        self.assertTrue(out["has_more"])
        self.assertEqual(out["next_start"], 101)
        nxt = server.api_playlist({"list": "PLabcdefghijklmnopqrstuvwxyz012345", "start": "101"})
        self.assertFalse(nxt["has_more"])
        self.assertEqual(len(nxt["items"]), 50)

    def test_mix_uses_watch_url(self):
        seed = "dQw4w9WgXcQ"
        out = server.api_playlist({"url": f"https://www.youtube.com/watch?v={seed}&list=RD{seed}"})
        self.assertTrue(out["is_mix"])
        self.assertIn(f"watch?v={seed}&list=RD{seed}", fake_ytdlp.CALLS[-1][0])
        self.assertEqual(out["items"][0]["id"], seed)

    def test_private_account_playlists_explained(self):
        with self.assertRaises(server.ApiError) as cm:
            server.api_playlist({"list": "WL"})
        self.assertEqual(cm.exception.code, "private")

    def test_bad_playlist(self):
        with self.assertRaises(server.ApiError) as cm:
            server.api_playlist({"url": "hello world"})
        self.assertEqual(cm.exception.status, 400)

    def test_playlist_errors_are_translated(self):
        with self.assertRaises(server.ApiError) as cm:
            server.api_playlist({"list": "FAIL_PRIVATE"})
        self.assertIn(cm.exception.code, ("private", "not_found"))

    def test_channel_tabs(self):
        out = server.api_channel({"ref": "@testchannel", "tab": "videos"})
        self.assertEqual(out["title"], "Test Channel")
        self.assertEqual(out["handle"], "@testchannel")
        self.assertEqual(out["subscribers"], 1_230_000)
        self.assertIn("=s176", out["avatar"])
        self.assertIn("w2560", out["banner"])                   # widest cropped banner
        self.assertEqual(len(out["items"]), 30)
        self.assertTrue(out["has_more"])
        self.assertIn("/@testchannel/videos", fake_ytdlp.CALLS[-1][0])
        shorts = server.api_channel({"ref": "@testchannel", "tab": "shorts"})
        self.assertTrue(all(i["is_short"] for i in shorts["items"]))
        pls = server.api_channel({"ref": "@testchannel", "tab": "playlists"})
        self.assertTrue(all(i["kind"] == "playlist" for i in pls["items"]))
        by_id = server.api_channel({"ref": "UC" + "a" * 22, "tab": "live"})
        self.assertIn("/channel/UC" + "a" * 22 + "/streams", fake_ytdlp.CALLS[-1][0])
        self.assertEqual(by_id["tab"], "streams")

    def test_channel_missing_tab_is_empty_not_error(self):
        out = server.api_channel({"ref": "@nostreams", "tab": "streams"})
        self.assertTrue(out["empty"])
        self.assertEqual(out["items"], [])

    def test_channel_ref_validation(self):
        for bad in ("", "http://evil.example", "@a", "../../etc/passwd"):
            with self.assertRaises(server.ApiError):
                server.api_channel({"ref": bad})

    def test_video_full(self):
        out = server.api_video({"id": "dQw4w9WgXcQ"})
        self.assertEqual(out["source"], "ytdlp")
        self.assertEqual(out["subscribers"], 5000)
        self.assertEqual(out["chapters"][1], {"start": 60, "end": 120, "title": "Middle"})
        self.assertTrue(out["embeddable"])
        self.assertFalse(fake_ytdlp.CALLS[-1][1]["extract_flat"])

    def test_video_falls_back_to_oembed(self):
        original = server.oembed
        server.oembed = lambda v: {"id": v, "title": "From oEmbed", "channel": "Chan", "embeddable": True}
        orig_extract = server.ytdlp_extract
        def boom(*a, **k):
            raise server.ApiError(503, "bot_check", "bot")
        server.ytdlp_extract = boom
        try:
            out = server.api_video({"id": "dQw4w9WgXcQ"})
        finally:
            server.oembed = original
            server.ytdlp_extract = orig_extract
        self.assertEqual(out["source"], "oembed")
        self.assertEqual(out["title"], "From oEmbed")
        self.assertEqual(out["warning"], "bot_check")

    def test_video_bad_id(self):
        with self.assertRaises(server.ApiError):
            server.api_video({"id": "short"})

    def test_related_uses_mix_and_filters_variants(self):
        out = server.api_related({"id": "dQw4w9WgXcQ", "title": "Some song", "uploader": "X"})
        self.assertEqual(out["source"], "mix")
        titles = [i["title"] for i in out["items"]]
        self.assertNotIn("Edited remix", titles)
        self.assertNotIn("dQw4w9WgXcQ", [i["id"] for i in out["items"]])

    def test_variant_filter_uses_word_boundaries(self):
        for ok in ("Discover Weekly", "Alive", "Credits roll", "Delivery", "Olive Garden", "Recovery"):
            self.assertFalse(server.is_variant(ok), ok)
        for bad in ("Song (Remix)", "Song - Lofi Remix", "Karaoke version", "Song slowed + reverb", "Nightcore - x"):
            self.assertTrue(server.is_variant(bad), bad)

    def test_related_falls_back_to_search(self):
        orig = server.ytdlp_extract
        calls = []
        def selective(url, **kw):
            calls.append(url)
            if "list=RD" in url:
                raise server.ApiError(404, "not_found", "x")
            return orig(url, **kw)
        server.ytdlp_extract = selective
        try:
            out = server.api_related({"id": "dQw4w9WgXcQ", "title": "Test video 1", "uploader": "Test Channel"})
        finally:
            server.ytdlp_extract = orig
        self.assertEqual(out["source"], "search")
        self.assertTrue(out["items"])

    def test_comments(self):
        out = server.api_comments({"id": "dQw4w9WgXcQ"})
        self.assertEqual([c["text"] for c in out["items"]], ["First!", "Pinned one"])   # replies dropped
        self.assertTrue(out["items"][1]["is_pinned"])
        args = fake_ytdlp.CALLS[-1][1]["extractor_args"]["youtube"]
        self.assertEqual(args["comment_sort"], ["top"])

    def test_error_translation(self):
        t = server.translate_error
        self.assertEqual(t(Exception("ERROR: Sign in to confirm you’re not a bot")).code, "bot_check")
        self.assertEqual(t(Exception("HTTP Error 429: Too Many Requests")).code, "rate_limited")
        self.assertEqual(t(Exception("Video unavailable")).code, "not_found")
        self.assertEqual(t(Exception("Private video. Sign in if you've been granted access")).code, "private")
        self.assertEqual(t(Exception("Join this channel to get access to members-only content")).code, "members_only")
        self.assertEqual(t(Exception("something weird")).code, "extract_failed")

    def test_cache_prevents_second_extraction(self):
        server.api_search({"q": "cache me"})
        n = len(fake_ytdlp.CALLS)
        server.api_search({"q": "cache me"})
        self.assertEqual(len(fake_ytdlp.CALLS), n)


class HttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        os.makedirs(os.path.join(cls.tmp.name, "assets", "js"))
        with open(os.path.join(cls.tmp.name, "index.html"), "w") as fh:
            fh.write("<!doctype html><title>app</title>")
        with open(os.path.join(cls.tmp.name, "assets", "js", "main.js"), "w") as fh:
            fh.write("export const x = 1;")
        server.FRONTEND_DIR = cls.tmp.name
        cls.httpd = server.ThreadedServer(("127.0.0.1", 0), server.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.tmp.cleanup()

    def get(self, path):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{self.port}{path}", timeout=10) as r:
                return r.status, r.headers, r.read()          # r.headers is case-insensitive
        except urllib.error.HTTPError as e:
            return e.code, e.headers, e.read()

    def test_ping(self):
        status, headers, body = self.get("/api/ping")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["status"], "ok")
        self.assertEqual(headers["Access-Control-Allow-Origin"], "*")

    def test_static_and_mime(self):
        status, headers, body = self.get("/")
        self.assertEqual(status, 200)
        self.assertIn(b"<title>app</title>", body)
        self.assertEqual(headers["Referrer-Policy"], "strict-origin-when-cross-origin")
        status, headers, _ = self.get("/assets/js/main.js")
        self.assertEqual(status, 200)
        self.assertTrue(headers["Content-Type"].startswith("text/javascript"))

    def test_spa_fallback_for_youtube_style_paths(self):
        for path in ("/watch?v=dQw4w9WgXcQ", "/@MrBeast/videos", "/playlist?list=PLx", "/results?search_query=a"):
            status, _, body = self.get(path)
            self.assertEqual(status, 200, path)
            self.assertIn(b"<title>app</title>", body)
        status, _, _ = self.get("/assets/missing.js")
        self.assertEqual(status, 404)

    def test_unknown_api_and_errors_are_json(self):
        status, _, body = self.get("/api/nope")
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(body)["code"], "not_found")
        status, _, body = self.get("/api/video?id=bad")
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["code"], "bad_id")

    def test_api_search_over_http(self):
        status, _, body = self.get("/api/search?q=hello&type=video")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["items"])

    def test_slow_extraction_does_not_block_ping(self):
        """Regression: the old single-threaded TCPServer froze everything during a slow request."""
        server.CACHE._data.clear()
        fake_ytdlp.DELAY["seconds"] = 1.5
        result = {}
        def slow():
            result["slow"] = self.get("/api/playlist?list=PLabcdefghijklmnopqrstuvwxyz012345")
        t = threading.Thread(target=slow)
        t.start()
        time.sleep(0.3)
        started = time.time()
        status, _, _ = self.get("/api/ping")
        elapsed = time.time() - started
        t.join()
        fake_ytdlp.DELAY["seconds"] = 0
        self.assertEqual(status, 200)
        self.assertLess(elapsed, 0.8)
        self.assertEqual(result["slow"][0], 200)


if __name__ == "__main__":
    unittest.main(verbosity=2)
