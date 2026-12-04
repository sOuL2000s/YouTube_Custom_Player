"""Voice/video signalling relay, media state, reactions and the shared whiteboard (pure logic, no network)."""
import os
import queue
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import ice
import rooms


def tok(i):
    return f"tok{i:02d}" + "x" * 20


def drain(q):
    out = []
    while True:
        try:
            out.append(q.get_nowait())
        except queue.Empty:
            return out


class Base(unittest.TestCase):
    def setUp(self):
        self.mgr = rooms.RoomManager(start_janitor=False)
        snap = self.mgr.create({"token": tok(0), "name": "Alice"})
        self.code = snap["code"]
        self.mids = [snap["you"]]
        for i in (1, 2):
            self.mids.append(self.mgr.join({"code": self.code, "token": tok(i), "name": f"U{i}"})["you"])
        self.room = self.mgr.get(self.code)
        self.q = [self.room.attach(m) for m in self.mids]
        for q in self.q:
            drain(q)

    def ev(self, i, type_, **kw):
        return self.mgr.event({"code": self.code, "token": tok(i), "type": type_, **kw})


class MediaAndSignalling(Base):
    def test_media_state_is_broadcast_and_in_roster(self):
        self.ev(0, "media", mic=True, cam=False, screen=True, camSid="{abc-1}", screenSid="{def-2}")
        evs = drain(self.q[1])
        self.assertEqual([e[0] for e in evs], ["members"])
        me = next(m for m in evs[0][1]["members"] if m["mid"] == self.mids[0])
        self.assertEqual(me["media"], {"mic": True, "cam": False, "screen": True, "camSid": "{abc-1}", "screenSid": "{def-2}"})

    def test_bad_stream_ids_are_dropped(self):
        self.ev(0, "media", mic=True, camSid="<script>alert(1)</script>")
        self.assertIsNone(self.room.members[self.mids[0]].media["camSid"])

    def test_offer_goes_to_exactly_one_member(self):
        r = self.ev(0, "rtc", to=self.mids[1], kind="offer", data={"type": "offer", "sdp": "v=0..."})
        self.assertTrue(r["delivered"])
        self.assertEqual(drain(self.q[1]), [("rtc", {"from": self.mids[0], "kind": "offer", "data": {"type": "offer", "sdp": "v=0..."}})])
        self.assertEqual(drain(self.q[2]), [])
        self.assertEqual(drain(self.q[0]), [])

    def test_ice_candidates_and_end_marker(self):
        self.ev(1, "rtc", to=self.mids[0], kind="ice", data={"candidate": "candidate:1 1 udp 1 1.2.3.4 5 typ host", "sdpMid": "0", "sdpMLineIndex": 0})
        self.ev(1, "rtc", to=self.mids[0], kind="ice", data=None)
        got = drain(self.q[0])
        self.assertEqual(got[0][1]["data"]["sdpMLineIndex"], 0)
        self.assertIsNone(got[1][1]["data"])

    def test_signalling_rejects_garbage(self):
        for bad in ({"type": "answer", "sdp": "x"}, {"type": "offer"}, {"type": "offer", "sdp": "x" * (rooms.MAX_SDP + 1)}, "str", None):
            with self.assertRaises(rooms.RoomError):
                self.ev(0, "rtc", to=self.mids[1], kind="offer", data=bad)
        with self.assertRaises(rooms.RoomError):
            self.ev(0, "rtc", to=self.mids[1], kind="ice", data={"candidate": 5})

    def test_cannot_signal_yourself_or_strangers_or_with_bad_kind(self):
        for kw in ({"to": self.mids[0]}, {"to": "nobody"}, {"to": self.mids[1], "kind": "evil"}):
            kw.setdefault("kind", "offer")
            r = self.ev(0, "rtc", data={"type": "offer", "sdp": "v"}, **kw)
            self.assertTrue(r.get("ignored"))
        for q in self.q:
            self.assertEqual(drain(q), [])

    def test_signalling_works_while_the_room_is_locked_and_has_its_own_flood_bucket(self):
        self.ev(0, "lock", locked=True)
        drain(self.q[2])
        for _ in range(150):                                       # a burst of ICE candidates is normal
            r = self.ev(2, "rtc", to=self.mids[0], kind="ice", data={"candidate": "candidate:x"})
            self.assertTrue(r["ok"])
        self.assertTrue(self.ev(2, "chat", text="still allowed")["ok"])    # main bucket untouched

    def test_reactions(self):
        self.ev(0, "react", emoji="🎉")
        got = drain(self.q[2])
        self.assertEqual((got[0][0], got[0][1]["emoji"], got[0][1]["name"]), ("react", "🎉", "Alice"))
        self.assertTrue(self.ev(0, "react", emoji="<b>")["ignored"])
        self.assertEqual(drain(self.q[1]), [("react", got[0][1])])


class Whiteboard(Base):
    def stroke(self, sid="aaaa1111", tool="pen", **kw):
        return {"id": sid, "tool": tool, "color": "#ff0000", "size": 4, "x": 10, "y": 20, **kw}

    def test_live_stroke_begin_points_end(self):
        self.ev(0, "draw", op="begin", **self.stroke())
        self.ev(0, "draw", op="pts", id="aaaa1111", pts=[11, 21, 12, 22])
        self.ev(0, "draw", op="end", id="aaaa1111", pts=[13, 23])
        board = self.room.board
        self.assertEqual(board[0]["pts"], [10, 20, 11, 21, 12, 22, 13, 23])
        self.assertTrue(board[0]["done"])
        kinds = [e[1]["op"] for e in drain(self.q[1]) if e[0] == "draw"]
        self.assertEqual(kinds, ["begin", "pts", "end"])

    def test_late_joiner_gets_the_board(self):
        self.ev(0, "draw", op="add", stroke={**self.stroke("bbbb2222", "rect"), "pts": [0, 0, 100, 50]})
        snap = self.mgr.join({"code": self.code, "token": tok(7), "name": "Late"})
        self.assertEqual(len(snap["board"]), 1)
        self.assertEqual(snap["board"][0]["pts"], [0, 0, 100, 50])

    def test_shapes_are_replaced_not_grown(self):
        self.ev(0, "draw", op="begin", **self.stroke("cccc3333", "line"))
        self.assertEqual(self.room.board[0]["pts"], [10, 20, 10, 20])
        self.ev(0, "draw", op="pts", id="cccc3333", pts=[10, 20, 300, 400])
        self.ev(0, "draw", op="pts", id="cccc3333", pts=[10, 20, 500, 600])
        self.assertEqual(self.room.board[0]["pts"], [10, 20, 500, 600])

    def test_only_the_owner_can_extend_or_undo(self):
        self.ev(0, "draw", op="begin", **self.stroke())
        self.ev(1, "draw", op="pts", id="aaaa1111", pts=[99, 99])
        self.assertEqual(self.room.board[0]["pts"], [10, 20])
        self.ev(0, "draw", op="end", id="aaaa1111")
        self.ev(1, "draw", op="remove", id="aaaa1111")
        self.assertEqual(len(self.room.board), 1)
        drain(self.q[2])
        self.ev(0, "draw", op="remove", id="aaaa1111")
        self.assertEqual(self.room.board, [])
        self.assertEqual(self.room.board_points, 0)
        self.assertEqual(drain(self.q[2])[0][1]["op"], "remove")

    def test_clear_by_anyone(self):
        self.ev(0, "draw", op="add", stroke={**self.stroke(), "pts": [1, 2, 3, 4]})
        self.ev(2, "draw", op="clear")
        self.assertEqual((self.room.board, self.room.board_points), ([], 0))

    def test_sanitising(self):
        self.ev(0, "draw", op="add", stroke={"id": "dddd4444", "tool": "pen", "color": "red;evil", "size": 9999, "pts": [-50, 99999, "x", 3, 4]})
        st = self.room.board[0]
        self.assertEqual((st["color"], st["size"], st["pts"]), ("#111111", 64, [0, 900, 0, 3]))
        self.ev(0, "draw", op="add", stroke={"id": "eeee5555", "tool": "laser", "pts": [1, 2]})
        self.ev(0, "draw", op="add", stroke={"id": "../etc", "tool": "pen", "pts": [1, 2]})
        self.ev(0, "draw", op="add", stroke={"id": "ffff6666", "tool": "pen", "pts": []})
        self.assertEqual(len(self.room.board), 1)
        with self.assertRaises(rooms.RoomError):
            self.ev(0, "draw", op="explode")

    def test_text_tool(self):
        self.ev(0, "draw", op="add", stroke={**self.stroke("gggg7777", "text"), "text": "  hi   there  "})
        self.assertEqual(self.room.board[0]["text"], "hi there")
        self.ev(0, "draw", op="add", stroke={**self.stroke("hhhh8888", "text"), "text": "   "})
        self.assertEqual(len(self.room.board), 1)

    def test_duplicate_ids_ignored(self):
        self.ev(0, "draw", op="add", stroke={**self.stroke(), "pts": [1, 2]})
        self.ev(1, "draw", op="add", stroke={**self.stroke(), "pts": [3, 4]})
        self.assertEqual(len(self.room.board), 1)

    def test_limits_drop_oldest(self):
        old = rooms.BOARD_MAX_STROKES
        rooms.BOARD_MAX_STROKES = 5
        try:
            for i in range(8):
                self.ev(0, "draw", op="add", stroke={**self.stroke(f"id{i:06d}"), "pts": [i, i]})
        finally:
            rooms.BOARD_MAX_STROKES = old
        self.assertEqual([s["id"] for s in self.room.board], [f"id{i:06d}" for i in range(3, 8)])
        self.assertEqual(self.room.board_points, 10)

    def test_cursor_is_relayed_not_stored(self):
        self.ev(0, "draw", op="cursor", x=5000, y=-4)
        got = [e for e in drain(self.q[1]) if e[0] == "draw"][0][1]
        self.assertEqual((got["op"], got["x"], got["y"]), ("cursor", 1600, 0))
        self.assertEqual(self.room.board, [])

    def test_board_survives_a_server_restart_via_rejoin(self):
        self.ev(0, "draw", op="add", stroke={**self.stroke(), "pts": [1, 2, 3, 4]})
        board = self.room.board
        fresh = rooms.RoomManager(start_janitor=False)
        snap = fresh.join({"code": self.code, "token": tok(0), "name": "Alice", "rejoin": {"state": None, "queue": [], "board": board}})
        self.assertEqual(snap["board"][0]["pts"], [1, 2, 3, 4])


class IceConfig(unittest.TestCase):
    def test_default_is_stun_only(self):
        r = ice.ice_servers({})
        self.assertEqual(len(r["iceServers"]), 1)
        self.assertFalse(r["relay"])
        self.assertTrue(all(u.startswith("stun:") for u in r["iceServers"][0]["urls"]))

    def test_static_turn(self):
        r = ice.ice_servers({"TURN_URLS": "turn:t.example.com:3478?transport=udp,turns:t.example.com:5349", "TURN_USERNAME": "u", "TURN_CREDENTIAL": "p"})
        t = r["iceServers"][1]
        self.assertEqual((t["username"], t["credential"], len(t["urls"])), ("u", "p", 2))
        self.assertTrue(r["relay"])

    def test_rest_secret_matches_coturn_algorithm(self):
        import base64, hashlib, hmac
        r = ice.ice_servers({"TURN_URLS": "turn:t.example.com:3478", "TURN_SECRET": "topsecret", "TURN_TTL": "100"}, now=1000)
        t = r["iceServers"][1]
        self.assertEqual(t["username"], "1100")
        self.assertEqual(t["credential"], base64.b64encode(hmac.new(b"topsecret", b"1100", hashlib.sha1).digest()).decode())

    def test_junk_urls_and_incomplete_turn_are_ignored(self):
        r = ice.ice_servers({"STUN_URLS": "javascript:alert(1),stun:ok.example.com:3478", "TURN_URLS": "turn:a.example.com"})
        self.assertEqual(r["iceServers"], [{"urls": ["stun:ok.example.com:3478"]}])     # TURN without credentials is skipped


class QueueAttribution(unittest.TestCase):
    def test_items_remember_who_added_them(self):
        mgr = rooms.RoomManager(start_janitor=False)
        item = {"id": "dQw4w9WgXcQ", "title": "Initial"}
        snap = mgr.create({"token": tok(0), "name": "Alice", "queue": [item]})
        code, alice = snap["code"], snap["you"]
        self.assertEqual(snap["queue"][0]["by"], "Alice")           # what the creator already had queued
        self.assertEqual(snap["queue"][0]["by_mid"], alice)
        bob = mgr.join({"code": code, "token": tok(1), "name": "Bob"})["you"]
        mgr.event({"code": code, "token": tok(1), "type": "queue_add", "items": [{"id": "9bZkp7q19f0", "title": "Mine", "by": "Mallory", "by_mid": alice}]})
        q = mgr.join({"code": code, "token": tok(1), "name": "Bob"})["queue"]
        self.assertEqual([(i["by"], i["by_mid"]) for i in q], [("Alice", alice), ("Bob", bob)])   # a client cannot claim somebody else's name

    def test_restart_keeps_attribution(self):
        mgr = rooms.RoomManager(start_janitor=False)
        rejoin = {"state": None, "queue": [{"id": "dQw4w9WgXcQ", "by": "Zoe", "by_mid": "0123456789"}, {"id": "9bZkp7q19f0", "by": "Y", "by_mid": "<script>"}]}
        snap = mgr.join({"code": "ABCDEF", "token": tok(5), "name": "Zoe", "rejoin": rejoin})
        self.assertEqual([(i["by"], i["by_mid"]) for i in snap["queue"]], [("Zoe", "0123456789"), ("Y", None)])


if __name__ == "__main__":
    unittest.main()
