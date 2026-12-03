import os, sys, unittest, json
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import feed

CH1, CH2 = "UC" + "a" * 22, "UC" + "b" * 22

def atom(name, entries):
    body = "".join(f"""<entry><yt:videoId>{vid}</yt:videoId><title>{title}</title>
      <author><name>{name}</name></author><published>{pub}</published>
      <media:group><media:thumbnail url="x"/><media:community><media:statistics views="{views}"/></media:community></media:group></entry>"""
      for vid, title, pub, views in entries)
    return (f'''<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/"
      xmlns="http://www.w3.org/2005/Atom"><title>{name}</title><author><name>{name}</name></author>{body}</feed>''')


class FeedTests(unittest.TestCase):
    def svc(self, docs):
        calls = []
        def fetch(cid):
            calls.append(cid)
            d = docs[cid]
            if isinstance(d, Exception):
                raise d
            return d.encode()
        s = feed.FeedService(fetch=fetch)
        s.calls = calls
        return s

    def test_merge_sort_and_shape(self):
        s = self.svc({
            CH1: atom("Alpha", [("aaaaaaaaaaa", "Old one", "2024-01-01T00:00:00+00:00", 5), ("bbbbbbbbbbb", "Newest", "2025-06-01T12:00:00+00:00", 99)]),
            CH2: atom("Beta", [("ccccccccccc", "Middle", "2025-01-01T00:00:00+00:00", 7)]),
        })
        r = s.latest([CH1, CH2])
        self.assertEqual([v["id"] for v in r["items"]], ["bbbbbbbbbbb", "ccccccccccc", "aaaaaaaaaaa"])
        v = r["items"][0]
        self.assertEqual((v["kind"], v["channel"], v["channel_id"], v["view_count"]), ("video", "Alpha", CH1, 99))
        self.assertTrue(v["thumbnail"].startswith("https://i.ytimg.com/vi/bbbbbbbbbbb/"))
        self.assertEqual(v["timestamp"], 1748779200)
        self.assertEqual((r["channels"], r["failed"]), (2, 0))

    def test_timezone_offset(self):
        self.assertEqual(feed._to_epoch("2025-06-01T12:00:00+02:00"), feed._to_epoch("2025-06-01T10:00:00Z"))
        self.assertIsNone(feed._to_epoch("nonsense"))

    def test_bad_ids_dedupe_and_cap(self):
        s = self.svc({CH1: atom("A", [])})
        r = s.latest(["", "x", "../etc", CH1, CH1, "UC" + "z" * 21])
        self.assertEqual(s.calls, [CH1])
        self.assertEqual(r["channels"], 1)
        many = ["UC" + chr(97 + i % 26) * 22 for i in range(200)]
        s2 = feed.FeedService(fetch=lambda c: atom("N", []).encode())
        self.assertLessEqual(s2.latest(many)["channels"], feed.MAX_CHANNELS_PER_REQUEST)

    def test_one_failure_does_not_break_the_page(self):
        s = self.svc({CH1: OSError("boom"), CH2: atom("B", [("ddddddddddd", "ok", "2025-01-01T00:00:00Z", 1)])})
        r = s.latest([CH1, CH2])
        self.assertEqual(len(r["items"]), 1)
        self.assertEqual(r["failed"], 1)

    def test_garbage_xml_is_a_failure_not_a_crash(self):
        s = self.svc({CH1: "<<not xml"})
        self.assertEqual(s.latest([CH1])["failed"], 1)

    def test_cache_and_per_channel_limit(self):
        entries = [(f"v{i:010d}", f"t{i}", f"2025-01-{i + 1:02d}T00:00:00Z", i) for i in range(10)]
        s = self.svc({CH1: atom("A", entries)})
        self.assertEqual(len(s.latest([CH1], per_channel=3)["items"]), 3)
        s.latest([CH1])
        self.assertEqual(s.calls, [CH1])         # second call served from cache

    def test_titles_cannot_inject_markup(self):
        s = self.svc({CH1: atom("A", [("eeeeeeeeeee", "&lt;img src=x onerror=alert(1)&gt;", "2025-01-01T00:00:00Z", 1)])})
        self.assertEqual(s.latest([CH1])["items"][0]["title"], "<img src=x onerror=alert(1)>")   # data, rendered with textContent by the UI


class FeedHttpTests(unittest.TestCase):
    """The real routes through the real server."""
    @classmethod
    def setUpClass(cls):
        import fake_ytdlp
        fake_ytdlp.install()
        import server
        cls.server = server
        server.FEEDS.set_fetch(lambda cid: atom("Chan", [("fffffffffff", "Hello", "2025-02-02T00:00:00Z", 3)]).encode())

    def test_routes_registered(self):
        self.assertIn("/api/feed", self.server.ROUTES)
        self.assertIn("/api/auth/config", self.server.ROUTES)

    def test_feed_requires_channels(self):
        with self.assertRaises(self.server.ApiError):
            self.server.api_feed({})

    def test_feed_ok(self):
        r = self.server.api_feed({"channels": f"{CH1},{CH2}"})
        self.assertEqual(r["channels"], 2)
        self.assertEqual(r["items"][0]["title"], "Hello")

    def test_auth_config_shape(self):
        r = self.server.api_auth_config({})
        self.assertEqual(set(r), {"google_client_id", "enabled"})
        self.assertEqual(r["enabled"], bool(r["google_client_id"]))


if __name__ == "__main__":
    unittest.main()
