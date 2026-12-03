"""
Watch Together tests (no network, no yt-dlp needed):

    python -I -m unittest discover -s backend/tests -v
"""
import http.client
import json
import os
import queue
import sys
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))

import fake_ytdlp  # noqa: E402

fake_ytdlp.install()
import rooms  # noqa: E402
import server  # noqa: E402

VID_A = "dQw4w9WgXcQ"
VID_B = "9bZkp7q19f0"


def item(vid=VID_A, title="Song"):
    return {"id": vid, "title": title, "channel": "Chan", "duration": 200,
            "thumbnail": f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg"}


def tok(n):
    return f"token-{n}-" + "x" * 16


def drain(q):
    out = []
    while True:
        try:
            out.append(q.get_nowait())
        except queue.Empty:
            return out


class RoomLogicTests(unittest.TestCase):
    def setUp(self):
        self.mgr = rooms.RoomManager(start_janitor=False)

    def make(self, n_members=2):
        snap = self.mgr.create({"token": tok(0), "name": "Alice"})
        code = snap["code"]
        members = [(tok(0), snap["you"])]
        for i in range(1, n_members):
            s = self.mgr.join({"code": code, "token": tok(i), "name": f"User{i}"})
            members.append((tok(i), s["you"]))
        return code, members

    def ev(self, code, token, type_, **kw):
        return self.mgr.event({"code": code, "token": token, "type": type_, **kw})

    def test_create_and_join(self):
        code, members = self.make(3)
        self.assertEqual(len(code), rooms.CODE_LEN)
        room = self.mgr.get(code)
        self.assertEqual(len(room.members), 3)
        self.assertEqual(room.host, members[0][1])
        info = self.mgr.info({"code": code.lower()})
        self.assertTrue(info["exists"])
        self.assertEqual(info["members"], 3)

    def test_join_accepts_sloppy_codes_and_is_idempotent(self):
        code, _ = self.make(1)
        s = self.mgr.join({"code": f" {code[:3].lower()}-{code[3:]} ", "token": tok(5), "name": "Bob"})
        again = self.mgr.join({"code": code, "token": tok(5), "name": "Bob"})
        self.assertEqual(s["you"], again["you"])
        self.assertEqual(len(self.mgr.get(code).members), 2)

    def test_unknown_room(self):
        with self.assertRaises(rooms.RoomError) as cm:
            self.mgr.join({"code": "ZZZZZZ", "token": tok(1), "name": "x"})
        self.assertEqual(cm.exception.status, 404)
        self.assertFalse(self.mgr.info({"code": "ZZZZZZ"})["exists"])

    def test_bad_token_and_code(self):
        with self.assertRaises(rooms.RoomError):
            self.mgr.create({"token": "short"})
        with self.assertRaises(rooms.RoomError):
            self.mgr.join({"code": "!!", "token": tok(1)})

    def test_wrong_token_is_not_a_member(self):
        code, _ = self.make(1)
        with self.assertRaises(rooms.RoomError):
            self.ev(code, tok(99), "pause", pos=1)

    def test_no_member_limit(self):
        code, _ = self.make(1)
        for i in range(1, 300):
            self.mgr.join({"code": code, "token": tok(i), "name": f"U{i}"})
        self.assertEqual(len(self.mgr.get(code).members), 300)

    def test_load_play_pause_seek(self):
        code, ms = self.make(2)
        t0 = ms[0][0]
        room = self.mgr.get(code)
        q = room.attach(ms[1][1])
        drain(q)
        self.assertTrue(self.ev(code, t0, "load", item=item(), force=True, start=12)["ok"])
        (kind, data), = [m for m in drain(q) if m[0] == "state"]
        self.assertEqual(data["kind"], "load")
        self.assertEqual(data["state"]["video"]["id"], VID_A)
        self.assertTrue(data["state"]["playing"])
        self.assertEqual(data["state"]["pos"], 12)

        self.ev(code, t0, "pause", pos=33.5, vid=VID_A)
        st = [m for m in drain(q) if m[0] == "state"][-1][1]["state"]
        self.assertFalse(st["playing"])
        self.assertEqual(st["pos"], 33.5)

        self.ev(code, ms[1][0], "seek", pos=100, vid=VID_A)
        st = [m for m in drain(q) if m[0] == "state"][-1][1]["state"]
        self.assertEqual(st["pos"], 100)
        self.assertFalse(st["playing"])

        self.ev(code, ms[1][0], "play", pos=100, vid=VID_A)
        st = [m for m in drain(q) if m[0] == "state"][-1][1]["state"]
        self.assertTrue(st["playing"])
        self.assertGreater(st["rev"], 3)

    def test_stale_events_are_rejected(self):
        code, ms = self.make(2)
        self.ev(code, ms[0][0], "load", item=item(VID_A), force=True)
        self.ev(code, ms[0][0], "load", item=item(VID_B), force=True)
        r = self.ev(code, ms[1][0], "pause", pos=5, vid=VID_A)       # sent by someone still on video A
        self.assertFalse(r["ok"])
        self.assertEqual(r["error"], "stale")
        self.assertEqual(r["state"]["video"]["id"], VID_B)
        self.assertTrue(r["state"]["playing"])

    def test_auto_advance_race_first_one_wins(self):
        code, ms = self.make(2)
        self.ev(code, ms[0][0], "load", item=item(VID_A), force=True)
        a = self.ev(code, ms[0][0], "load", item=item(VID_B), basis=VID_A)
        b = self.ev(code, ms[1][0], "load", item=item("abcdefghijk"), basis=VID_A)
        self.assertTrue(a["ok"])
        self.assertFalse(b["ok"])
        self.assertEqual(self.mgr.get(code).state["video"]["id"], VID_B)

    def test_first_load_needs_empty_basis(self):
        code, ms = self.make(1)
        self.assertTrue(self.ev(code, ms[0][0], "load", item=item(), basis=None)["ok"])
        self.assertFalse(self.ev(code, ms[0][0], "load", item=item(VID_B), basis=None)["ok"])

    def test_position_follows_the_clock(self):
        code, ms = self.make(1)
        self.ev(code, ms[0][0], "load", item=item(), force=True, start=10)
        room = self.mgr.get(code)
        base = room.state["at"]
        self.assertAlmostEqual(room.position(base + 5000), 15, places=3)
        self.ev(code, ms[0][0], "rate", rate=2)
        s = room.state
        self.assertAlmostEqual(room.position(s["at"] + 5000), s["pos"] + 10, places=3)
        self.ev(code, ms[0][0], "pause", pos=40, vid=VID_A)
        self.assertAlmostEqual(room.position(room.state["at"] + 9000), 40, places=3)

    def test_rate_snaps_to_youtube_rates(self):
        code, ms = self.make(1)
        self.ev(code, ms[0][0], "load", item=item(), force=True)
        self.ev(code, ms[0][0], "rate", rate=1.4)
        self.assertEqual(self.mgr.get(code).state["rate"], 1.5)
        self.ev(code, ms[0][0], "rate", rate=99)
        self.assertEqual(self.mgr.get(code).state["rate"], 2.0)

    def test_ended_pauses_at_the_end(self):
        code, ms = self.make(1)
        self.ev(code, ms[0][0], "load", item=item(), force=True)
        self.ev(code, ms[0][0], "ended", vid=VID_A)
        st = self.mgr.get(code).state
        self.assertFalse(st["playing"])
        self.assertEqual(st["pos"], 200)

    def test_shared_queue(self):
        code, ms = self.make(2)
        r = self.ev(code, ms[1][0], "queue_add", items=[item(VID_A, "A"), item(VID_B, "B"), {"id": "bad"}])
        self.assertEqual(r["added"], 2)
        room = self.mgr.get(code)
        self.assertEqual([i["title"] for i in room.queue], ["A", "B"])
        self.assertEqual(room.queue[0]["by"], "User1")
        self.ev(code, ms[0][0], "queue_add", items=[item("abcdefghijk", "N")], next=True)
        self.assertEqual([i["title"] for i in room.queue], ["N", "A", "B"])
        qid = room.queue[2]["qid"]
        self.ev(code, ms[0][0], "queue_move", qid=qid, to=0)
        self.assertEqual([i["title"] for i in room.queue], ["B", "N", "A"])
        self.ev(code, ms[0][0], "queue_take", qid=qid)
        self.ev(code, ms[1][0], "queue_take", qid=qid)                 # second taker: harmless no-op
        self.assertEqual([i["title"] for i in room.queue], ["N", "A"])
        self.ev(code, ms[0][0], "queue_clear")
        self.assertEqual(room.queue, [])

    def test_locked_room_only_host_controls(self):
        code, ms = self.make(2)
        self.ev(code, ms[0][0], "load", item=item(), force=True)
        self.assertFalse(self.ev(code, ms[1][0], "lock", locked=True)["ok"])   # not host
        self.assertTrue(self.ev(code, ms[0][0], "lock", locked=True)["ok"])
        r = self.ev(code, ms[1][0], "pause", pos=3, vid=VID_A)
        self.assertEqual(r["error"], "locked")
        self.assertTrue(self.mgr.get(code).state["playing"])
        self.assertTrue(self.ev(code, ms[1][0], "chat", text="hi")["ok"])        # chat is always open
        self.assertTrue(self.ev(code, ms[1][0], "queue_add", items=[item()])["ok"])
        self.assertTrue(self.ev(code, ms[0][0], "pause", pos=3, vid=VID_A)["ok"])

    def test_host_transfer_and_succession(self):
        code, ms = self.make(3)
        room = self.mgr.get(code)
        self.ev(code, ms[0][0], "host", to=ms[2][1])
        self.assertEqual(room.host, ms[2][1])
        self.mgr.leave({"code": code, "token": ms[2][0]})
        self.assertIn(room.host, (ms[0][1], ms[1][1]))
        self.assertEqual(len(room.members), 2)

    def test_chat_is_clean_and_capped(self):
        code, ms = self.make(1)
        self.ev(code, ms[0][0], "chat", text="  hello \x00\n  world  ")
        self.ev(code, ms[0][0], "chat", text="x" * 5000)
        self.ev(code, ms[0][0], "chat", text="   ")
        chat = self.mgr.get(code).chat
        self.assertEqual(chat[0]["text"], "hello world")
        self.assertEqual(len(chat[1]["text"]), 500)
        self.assertEqual(len(chat), 2)

    def test_thumbnail_cannot_point_anywhere_else(self):
        it = rooms.sanitize_item({"id": VID_A, "thumbnail": "https://evil.example/track.gif"})
        self.assertEqual(it["thumbnail"], f"https://i.ytimg.com/vi/{VID_A}/mqdefault.jpg")
        it = rooms.sanitize_item({"id": VID_A, "thumbnail": "http://i.ytimg.com/x.jpg"})
        self.assertTrue(it["thumbnail"].startswith("https://"))
        self.assertIsNone(rooms.sanitize_item({"id": "../../etc/passwd"}))

    def test_disconnected_members_are_removed_after_grace(self):
        code, ms = self.make(2)
        room = self.mgr.get(code)
        q = room.attach(ms[0][1])
        room.attach(ms[1][1])
        room.detach(ms[1][1], room.members[ms[1][1]].streams[0])
        self.mgr.sweep(time.time() + 1)
        self.assertEqual(len(room.members), 2)                    # still within the grace period
        self.mgr.sweep(time.time() + rooms.GRACE_SECONDS + 5)
        self.assertEqual(list(room.members), [ms[0][1]])
        self.assertIsNotNone(q)

    def test_empty_room_expires_but_survives_for_a_while(self):
        code, ms = self.make(1)
        self.mgr.leave({"code": code, "token": ms[0][0]})
        self.mgr.sweep(time.time() + 60)
        self.assertIsNotNone(self.mgr.get(code))                  # people can come back to the link
        self.mgr.sweep(time.time() + rooms.EMPTY_ROOM_TTL + 60)
        self.assertIsNone(self.mgr.get(code))

    def test_room_is_recreated_after_a_server_restart(self):
        snap = self.mgr.join({
            "code": "ABCDEF", "token": tok(1), "name": "Zed",
            "rejoin": {"state": {"video": item(), "playing": True, "pos": 77}, "queue": [item(VID_B, "Q")],
                       "host": True, "locked": True},
        })
        self.assertEqual(snap["code"], "ABCDEF")
        self.assertEqual(snap["state"]["video"]["id"], VID_A)
        self.assertEqual(snap["state"]["pos"], 77)
        self.assertEqual(snap["queue"][0]["title"], "Q")
        self.assertEqual(snap["host"], snap["you"])
        self.assertTrue(snap["locked"])
        # a second tab joins the revived room normally
        s2 = self.mgr.join({"code": "ABCDEF", "token": tok(2), "name": "Yan", "rejoin": {"state": {}}})
        self.assertEqual(s2["state"]["video"]["id"], VID_A)
        self.assertEqual(s2["host"], snap["you"])

    def test_creating_with_a_video_playing(self):
        snap = self.mgr.create({"token": tok(0), "name": "A", "state": {"video": item(), "playing": True, "pos": 5}})
        self.assertEqual(snap["state"]["video"]["id"], VID_A)
        self.assertEqual(snap["state"]["pos"], 5)

    def test_flood_protection_does_not_hurt_normal_use(self):
        code, ms = self.make(1)
        results = [self.ev(code, ms[0][0], "chat", text=str(i)) for i in range(200)]
        self.assertTrue(all(r["ok"] for r in results[:60]))
        self.assertTrue(any(r.get("error") == "rate_limited" for r in results))

    def test_bad_events(self):
        code, ms = self.make(1)
        with self.assertRaises(rooms.RoomError):
            self.ev(code, ms[0][0], "explode")
        with self.assertRaises(rooms.RoomError):
            self.ev(code, ms[0][0], "load", item={"id": "nope"}, force=True)
        r = self.ev(code, ms[0][0], "seek", pos=1)               # nothing is playing yet
        self.assertEqual(r["error"], "stale")
        self.ev(code, ms[0][0], "load", item=item(), force=True)
        self.ev(code, ms[0][0], "seek", pos="NaN")               # junk numbers are clamped, not trusted
        self.assertEqual(self.mgr.get(code).state["pos"], 0)


class HttpRoomTests(unittest.TestCase):
    """The same thing through the real HTTP server, including the SSE stream."""

    @classmethod
    def setUpClass(cls):
        cls.httpd = server.ThreadedServer(("127.0.0.1", 0), server.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def post(self, path, body):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request("POST", path, json.dumps(body), {"Content-Type": "text/plain;charset=UTF-8"})
        res = conn.getresponse()
        data = json.loads(res.read())
        conn.close()
        return res.status, res.getheader("Access-Control-Allow-Origin"), data

    def get(self, path):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request("GET", path)
        res = conn.getresponse()
        data = json.loads(res.read())
        conn.close()
        return res.status, data

    def stream(self, code, token):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request("GET", f"/api/room/stream?code={code}&token={token}")
        res = conn.getresponse()
        return conn, res

    @staticmethod
    def read_event(res):
        event, data = None, []
        while True:
            line = res.readline().decode("utf-8")
            if line == "":
                return None
            line = line.rstrip("\n")
            if line.startswith(":") or line.startswith("retry:"):
                continue
            if line == "":
                if event:
                    return event, json.loads("".join(data))
                continue
            if line.startswith("event:"):
                event = line[6:].strip()
            elif line.startswith("data:"):
                data.append(line[5:].strip())

    def read_until(self, res, name, limit=20):
        for _ in range(limit):
            got = self.read_event(res)
            if got is None:
                break
            if got[0] == name:
                return got[1]
        self.fail(f"never saw {name!r}")

    def test_ping_reports_watch_together(self):
        status, data = self.get("/api/ping")
        self.assertTrue(data["watch_together"])
        self.assertIn("rooms", data)

    def test_clock_endpoint(self):
        status, data = self.get("/api/room/time")
        self.assertAlmostEqual(data["now"] / 1000, time.time(), delta=5)

    def test_two_people_stay_in_sync_over_sse(self):
        status, cors, snap = self.post("/api/room/create", {"token": tok(1), "name": "Alice"})
        self.assertEqual(status, 200)
        self.assertEqual(cors, "*")
        code = snap["code"]
        status, _, snap_b = self.post("/api/room/join", {"code": code, "token": tok(2), "name": "Bob"})
        self.assertEqual(status, 200)

        conn_a, res_a = self.stream(code, tok(1))
        conn_b, res_b = self.stream(code, tok(2))
        try:
            self.assertEqual(res_a.status, 200)
            self.assertIn("text/event-stream", res_a.getheader("Content-Type"))
            first = self.read_event(res_a)
            self.assertEqual(first[0], "snapshot")
            self.assertEqual(first[1]["code"], code)
            self.read_until(res_b, "snapshot")

            status, _, r = self.post("/api/room/event", {"code": code, "token": tok(1), "type": "load",
                                                          "force": True, "item": item(), "start": 4})
            self.assertTrue(r["ok"])
            for res in (res_a, res_b):
                st = self.read_until(res, "state")
                self.assertEqual(st["kind"], "load")
                self.assertEqual(st["state"]["video"]["id"], VID_A)

            self.post("/api/room/event", {"code": code, "token": tok(2), "type": "chat", "text": "hello <b>there</b>"})
            msg = self.read_until(res_a, "chat")
            self.assertEqual(msg["name"], "Bob")
            self.assertEqual(msg["text"], "hello <b>there</b>")           # stored verbatim, escaped by the client

            self.post("/api/room/event", {"code": code, "token": tok(2), "type": "pause", "pos": 9, "vid": VID_A})
            st = self.read_until(res_a, "state")
            self.assertEqual((st["kind"], st["by"]), ("pause", snap_b["you"]))
            self.assertFalse(st["state"]["playing"])
        finally:
            conn_a.close()
            conn_b.close()

    def test_errors_are_json(self):
        status, _, data = self.post("/api/room/join", {"code": "NOROOM", "token": tok(3), "name": "x"})
        self.assertEqual(status, 404)
        self.assertEqual(data["code"], "room_not_found")
        status, _, data = self.post("/api/room/create", {"token": "bad"})
        self.assertEqual(status, 400)
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request("POST", "/api/room/create", "not json", {"Content-Type": "text/plain"})
        res = conn.getresponse()
        self.assertEqual(res.status, 400)
        res.read()
        conn.close()
        status, data = self.get("/api/room/info?code=!!")
        self.assertEqual(status, 400)

    def test_stream_for_unknown_member_is_a_404(self):
        _, _, snap = self.post("/api/room/create", {"token": tok(4), "name": "A"})
        conn, res = self.stream(snap["code"], tok(77))
        self.assertEqual(res.status, 404)
        res.read()
        conn.close()

    def test_leaving_removes_you_and_closes_the_stream(self):
        _, _, snap = self.post("/api/room/create", {"token": tok(5), "name": "A"})
        code = snap["code"]
        self.post("/api/room/join", {"code": code, "token": tok(6), "name": "B"})
        conn_a, res_a = self.stream(code, tok(5))
        conn_b, res_b = self.stream(code, tok(6))
        try:
            self.read_until(res_a, "snapshot")
            self.read_until(res_b, "snapshot")
            self.post("/api/room/leave", {"code": code, "token": tok(6)})
            members = self.read_until(res_a, "members")
            while len(members["members"]) != 1:
                members = self.read_until(res_a, "members")
            self.assertEqual(members["members"][0]["name"], "A")
            self.assertIsNone(self.read_until_closed(res_b))
        finally:
            conn_a.close()
            conn_b.close()

    def read_until_closed(self, res):
        for _ in range(10):
            if self.read_event(res) is None:
                return None
        return "still open"

    def test_options_preflight_allows_post(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request("OPTIONS", "/api/room/event")
        res = conn.getresponse()
        res.read()
        self.assertIn("POST", res.getheader("Access-Control-Allow-Methods"))
        conn.close()


if __name__ == "__main__":
    unittest.main()
