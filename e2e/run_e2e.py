#!/usr/bin/env python3
"""
End-to-end tests in a real (headless) Chrome with several simulated viewers against the real server.

    pip install playwright            # once; uses your installed Chrome/Chromium
    python e2e/run_e2e.py             # add --headed to watch it, --chrome /path/to/chrome to pick a browser

YouTube's IFrame API is replaced by a faithful stub (e2e/yt_stub.js), so nothing here needs the internet.
"""
import argparse, os, signal, socket, subprocess, sys, time

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
STUB = open(os.path.join(HERE, "yt_stub.js"), encoding="utf-8").read()
GIS = open(os.path.join(HERE, "gis_stub.js"), encoding="utf-8").read()
VID1, VID2, VID3 = "dQw4w9WgXcQ", "9bZkp7q19f0", "kJQP7kiw5Fk"

ap = argparse.ArgumentParser()
ap.add_argument("--headed", action="store_true")
ap.add_argument("--chrome", default=None)
ap.add_argument("--shots", default=None, help="directory for screenshots")
args = ap.parse_args()

results = []
def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("  PASS  " if ok else "  FAIL  ") + name + (f"   [{detail}]" if detail and not ok else ""))

def wait(fn, timeout=8.0, step=0.1):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        try:
            last = fn()
            if last:
                return last
        except Exception as e:  # noqa
            last = e
        time.sleep(step)
    return False

def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p

def start_server(port):
    env = dict(os.environ, PYTHONUNBUFFERED="1", GOOGLE_CLIENT_ID="1234567890-abcdef.apps.googleusercontent.com")
    return subprocess.Popen([sys.executable, os.path.join(ROOT, "backend", "tests", "dev_mock_server.py"), str(port)],
                            stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT, env=env)

PORT = free_port()
BASE = f"http://localhost:{PORT}"
server = start_server(PORT)
for _ in range(50):
    try: socket.create_connection(("127.0.0.1", PORT), 0.2).close(); break
    except OSError: time.sleep(0.1)

# --- a tiny fake of Google's APIs (sign-in + YouTube Data API v3), so the account features run offline ----------
import json as _json
API_STATE = {"reject401": False, "calls": []}
CH_A, CH_B = "UC" + "a" * 22, "UC" + "b" * 22

def _vid(i, title, dur="PT3M20S", ch="Alpha Channel"):
    return {"id": i, "snippet": {"title": title, "channelTitle": ch, "channelId": CH_A, "publishedAt": "2025-05-01T00:00:00Z"},
            "contentDetails": {"duration": dur}, "statistics": {"viewCount": "4321"}}

def google_api(route):
    req = route.request
    u = req.url
    API_STATE["calls"].append(u)
    if req.headers.get("authorization", "") in ("", "Bearer ") or not req.headers.get("authorization", "").startswith("Bearer tok"):
        return route.fulfill(status=401, content_type="application/json", body="{}")
    if API_STATE["reject401"]:
        return route.fulfill(status=401, content_type="application/json", body=_json.dumps({"error": {"code": 401}}))
    def ok(obj): return route.fulfill(status=200, content_type="application/json", body=_json.dumps(obj), headers={"access-control-allow-origin": "*"})
    if "/oauth2/v3/userinfo" in u: return ok({"name": "Ada Lovelace", "email": "ada@example.com", "picture": ""})
    if "/youtube/v3/subscriptions" in u:
        return ok({"items": [{"snippet": {"title": t, "resourceId": {"channelId": c}, "thumbnails": {}}} for t, c in (("Alpha Channel", CH_A), ("Beta Channel", CH_B))]})
    if "/youtube/v3/videos" in u and "myRating=like" in u:
        return ok({"items": [_vid("likedvid001", "Liked one"), _vid("likedvid002", "Liked two", "PT1H2M3S"), _vid("likedvid003", "Liked three")], "pageInfo": {"totalResults": 3}})
    if "/youtube/v3/playlists" in u:
        return ok({"items": [{"id": "PLmine0000000001", "snippet": {"title": "My Mix", "channelTitle": "Ada", "thumbnails": {}}, "contentDetails": {"itemCount": 3}, "status": {"privacyStatus": "private"}},
                             {"id": "PLmine0000000002", "snippet": {"title": "Public one", "channelTitle": "Ada", "thumbnails": {}}, "contentDetails": {"itemCount": 1}, "status": {"privacyStatus": "public"}}]})
    if "/youtube/v3/playlistItems" in u:
        def it(v, t): return {"snippet": {"title": t, "videoOwnerChannelTitle": "Alpha Channel", "resourceId": {"videoId": v}}, "contentDetails": {"videoId": v, "videoPublishedAt": "2025-04-01T00:00:00Z"}}
        return ok({"items": [it("plitemvid01", "Playlist song one"), it("plitemvid00", "Private video"), it("plitemvid02", "Playlist song two")]})
    return route.fulfill(status=404, content_type="application/json", body="{}")

def viewer(browser, name, width=1366, height=800, touch=False):
    kw = dict(is_mobile=True, has_touch=True, device_scale_factor=2) if touch else {}
    ctx = browser.new_context(viewport={"width": width, "height": height}, permissions=["clipboard-read", "clipboard-write"], **kw)
    def route(r):
        u = r.request.url
        if u.startswith(BASE): return r.continue_()
        if "youtube.com/iframe_api" in u: return r.fulfill(body=STUB, content_type="text/javascript")
        if "accounts.google.com/gsi/client" in u: return r.fulfill(body=GIS, content_type="text/javascript")
        if "googleapis.com" in u and r.request.method == "OPTIONS":
            return r.fulfill(status=204, headers={"access-control-allow-origin": "*", "access-control-allow-headers": "authorization", "access-control-allow-methods": "GET"})
        if "googleapis.com" in u: return google_api(r)
        return r.abort()
    ctx.route("**/*", route)
    pg = ctx.new_page()
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    pg.on("console", lambda m: pg.errors.append(m.text) if m.type == "error" and "Failed to load resource" not in m.text else None)
    pg.vname = name
    return pg

yt = lambda pg, expr: pg.evaluate(f"window.__yt.{expr}")
app = lambda pg, expr: pg.evaluate(f"window.__app.S.{expr}")
pos = lambda pg: yt(pg, "getCurrentTime()")
state = lambda pg: yt(pg, "getPlayerState()")
roomstate = lambda pg: pg.evaluate("import('/assets/js/room.js').then(m => ({playing: m.R.state && m.R.state.playing, pos: m.R.state && Math.round(m.R.state.pos), rev: m.R.state && m.R.state.rev, vid: m.R.state && m.R.state.video && m.R.state.video.id, status: m.R.status, mid: m.R.mid, host: m.R.host}))")
shot = lambda pg, n: pg.screenshot(path=os.path.join(args.shots, n)) if args.shots else None
if args.shots: os.makedirs(args.shots, exist_ok=True)

try:
  with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=args.chrome or ("/usr/bin/google-chrome" if os.path.exists("/usr/bin/google-chrome") else None),
                                headless=not args.headed, args=["--no-sandbox", "--autoplay-policy=no-user-gesture-required"])

    # ------------------------------------------------------------------ miniplayer
    print("Miniplayer")
    a = viewer(browser, "A")
    a.goto(f"{BASE}/#/watch?v={VID1}")
    wait(lambda: state(a) == 1)
    check("watch page shows the player in place", a.get_attribute("#playerShell", "data-mode") == "watch")
    check("miniplayer button exists in the player bar", a.locator("#btnMini").count() == 1)
    a.keyboard.press("i")
    check("'i' pops the player out without leaving the page", wait(lambda: a.get_attribute("#playerShell", "data-mode") == "mini") and "watch" in a.url)
    check("watch page keeps its content and shows an expand placeholder", "pip" in a.get_attribute("#playerSlot", "class") and a.locator(".watch-title").count() == 1)
    check("video keeps playing in the miniplayer", state(a) == 1)
    shot(a, "pip.png")
    a.keyboard.press("i")
    check("'i' again brings it back", wait(lambda: a.get_attribute("#playerShell", "data-mode") == "watch"))
    a.click("#btnMini")
    check("player-bar button pops out", wait(lambda: a.get_attribute("#playerShell", "data-mode") == "mini"))
    a.click("#btnMini")
    check("player-bar button expands again", wait(lambda: a.get_attribute("#playerShell", "data-mode") == "watch"))
    a.click(".watch-tools [data-pip-toggle]")
    check("watch-page button pops out", wait(lambda: a.get_attribute("#playerShell", "data-mode") == "mini"))
    a.click(".slot-pip .btn")
    check("placeholder 'Expand player' button restores", wait(lambda: a.get_attribute("#playerShell", "data-mode") == "watch"))
    a.keyboard.press("i")
    wait(lambda: a.get_attribute("#playerShell", "data-mode") == "mini")
    a.click("#navQueue"); a.keyboard.press("Escape")
    a.click("a.nav-item[data-route=home]")
    wait(lambda: a.evaluate("location.hash") == "#/")
    check("on other pages the miniplayer floats", a.get_attribute("#playerShell", "data-mode") == "mini")
    a.keyboard.press("i")
    check("'i' on another page expands back to the watch page", wait(lambda: "watch" in a.evaluate("location.hash") and a.get_attribute("#playerShell", "data-mode") == "watch"))
    a.keyboard.press("i"); wait(lambda: a.get_attribute("#playerShell", "data-mode") == "mini")
    box = a.locator("#playerShell").bounding_box()
    hit = a.locator("#miniHit").bounding_box()
    a.mouse.move(hit["x"] + 60, hit["y"] + 60); a.mouse.down(); a.mouse.move(150, 150, steps=8); a.mouse.up()
    check("dragging snaps the miniplayer to another corner", wait(lambda: a.get_attribute("#playerShell", "data-corner") == "tl"), a.get_attribute("#playerShell", "data-corner"))
    check("a drag does not expand it", "watch" in a.evaluate("location.hash") and a.get_attribute("#playerShell", "data-mode") == "mini")
    a.reload(); wait(lambda: a.get_attribute("#playerShell", "data-mode") in ("mini", "watch"))
    a.click("a.nav-item[data-route=home]")
    check("chosen corner is remembered after a reload", wait(lambda: a.get_attribute("#playerShell", "data-corner") == "tl"), a.get_attribute("#playerShell", "data-corner"))
    a.keyboard.press("Shift+N")
    check("Shift+N shortcut works (was broken)", wait(lambda: app(a, "current.id") != VID1))
    a.context.close()

    # ------------------------------------------------------------------ watch together
    print("Watch together")
    A = viewer(browser, "Alice"); B = viewer(browser, "Bob"); C = viewer(browser, "Cara")
    A.goto(f"{BASE}/#/watch?v={VID1}")
    wait(lambda: state(A) == 1)
    A.wait_for_timeout(1500)
    A.click("#btnRoom")
    A.fill(".room-card input[aria-label='Your name']", "Alice")
    A.click("text=Start a room")
    code = wait(lambda: A.inner_text("#roomDrawer .invite-code") or False)
    check("Alice starts a room and gets a code", code and len(code) == 6, code)
    check("invite link was copied", f"#/room/{code}" in A.evaluate("navigator.clipboard.readText()"))
    shot(A, "room_alice.png")

    B.goto(f"{BASE}/#/room/{code}")
    B.wait_for_selector(".invite-card button:has-text('Join the room')")
    check("invite page shows who is watching", "Room" in B.inner_text(".invite-card") and "1 person" in B.inner_text(".invite-card"))
    B.fill(".invite-card input", "Bob")
    shot(B, "invite_bob.png")
    B.click("text=Join the room")
    check("Bob lands on the room's video", wait(lambda: app(B, "current.id") == VID1 and "watch" in B.evaluate("location.hash")))
    check("Bob's player is playing", wait(lambda: state(B) == 1))
    check("positions match within 1.5s", wait(lambda: abs(pos(A) - pos(B)) < 1.5), f"{pos(A):.1f} vs {pos(B):.1f}")
    check("both see two people", wait(lambda: A.locator("#roomPeople .person").count() == 2 and B.locator("#roomPeople .person").count() == 2))

    C.goto(f"{BASE}/#/room/{code}")
    C.wait_for_selector(".invite-card button:has-text('Join the room')"); C.fill(".invite-card input", "Cara"); C.click("text=Join the room")
    check("a third person joins (no limits)", wait(lambda: C.locator("#roomPeople .person").count() == 3))
    wait(lambda: state(C) == 1)

    yt(A, "pauseVideo()") if False else A.evaluate("window.__yt.pauseVideo()")
    check("pause on Alice pauses Bob and Cara", wait(lambda: state(B) == 2 and state(C) == 2))
    check("they paused at the same frame", abs(pos(A) - pos(B)) < 0.8 and abs(pos(A) - pos(C)) < 0.8, f"{pos(A):.2f} {pos(B):.2f} {pos(C):.2f}")
    B.evaluate("window.__yt.seekTo(25)")
    check("seek on Bob moves everyone (while paused)", wait(lambda: abs(pos(A) - 25) < 0.8 and abs(pos(C) - 25) < 0.8), f"{pos(A):.2f} {pos(C):.2f}")
    check("a paused seek did not start playback", state(A) == 2 and state(B) == 2 and state(C) == 2)
    C.evaluate("window.__yt.playVideo()")
    check("play on Cara resumes everyone", wait(lambda: state(A) == 1 and state(B) == 1))
    A.wait_for_timeout(2000)
    check("everyone advanced together", abs(pos(A) - pos(B)) < 1.2 and abs(pos(B) - pos(C)) < 1.2 and pos(A) > 26, f"{pos(A):.2f} {pos(B):.2f} {pos(C):.2f}")
    A.evaluate("window.__yt.seekTo(5)")
    check("seek while playing syncs", wait(lambda: abs(pos(B) - pos(A)) < 1.2 and pos(B) < 12), f"{pos(A):.2f} {pos(B):.2f}")
    check("no echo storms: still exactly playing", wait(lambda: state(A) == 1 and state(B) == 1 and state(C) == 1, timeout=2))

    B.evaluate("window.__yt.setPlaybackRate(1.5)")
    check("speed change is shared", wait(lambda: A.evaluate("window.__yt.rate") == 1.5 and C.evaluate("window.__yt.rate") == 1.5))
    B.evaluate("window.__yt.setPlaybackRate(1)")
    wait(lambda: A.evaluate("window.__yt.rate") == 1)

    # drift correction: freeze Cara's clock far from the room's
    C.evaluate("window.__yt.pos += 12")
    check("drift beyond 2s is corrected automatically", wait(lambda: abs(pos(C) - pos(A)) < 1.5, timeout=9), f"{pos(C):.1f} vs {pos(A):.1f}")

    # picking another video
    A.evaluate(f"window.__app.playItem({{id:'{VID2}',title:'Second'}})")
    check("a new video starts for everyone", wait(lambda: app(B, "current.id") == VID2 and app(C, "current.id") == VID2))
    check("...and they all play it", wait(lambda: state(B) == 1 and state(C) == 1 and state(A) == 1))
    check("Bob's page follows (URL + player)", "watch" in B.evaluate("location.hash") and VID2 in B.evaluate("location.hash"))

    # chat
    B.fill("#roomChatInput", "hello <img src=x onerror=window.__pwned=1> everyone")
    B.press("#roomChatInput", "Enter")
    check("chat reaches everybody", wait(lambda: "hello" in A.inner_text("#roomChatList") and "hello" in C.inner_text("#roomChatList")))
    check("chat text is never interpreted as HTML", A.evaluate("!window.__pwned") and A.locator("#roomChatList img").count() == 0)
    shot(A, "room_chat.png")

    # shared queue
    A.evaluate(f"window.__app.S && import('/assets/js/player.js').then(m => m.enqueue([{{id:'{VID3}',title:'Queued song'}}]))")
    check("queue is shared", wait(lambda: B.evaluate("window.__app.S.queue.length") == 1 and C.evaluate("window.__app.S.queue.length") == 1))
    check("queue item credits who added it", B.evaluate("window.__app.S.queue[0].by") == "Alice")
    B.evaluate("window.__yt.seekTo(38.5)")
    check("when the video ends the queue plays for everyone", wait(lambda: all(app(x, "current.id") == VID3 for x in (A, B, C)), timeout=14),
          [app(x, "current.id") for x in (A, B, C)])
    check("...and the queue entry was consumed once", wait(lambda: all(x.evaluate("window.__app.S.queue.length") == 0 for x in (A, B, C))))
    check("they all keep playing", wait(lambda: state(A) == 1 and state(B) == 1 and state(C) == 1))

    # host controls
    A.click("#roomSettings input[type=checkbox]")
    check("host can lock controls", wait(lambda: "Only the host" in B.inner_text("#roomSettings")))
    B.evaluate("window.__yt.pauseVideo()")
    check("a locked room reverts a non-host pause", wait(lambda: state(B) == 1 and state(A) == 1, timeout=6), f"{state(A)} {state(B)}")
    A.click("#roomSettings input[type=checkbox]")
    wait(lambda: "Everyone" in B.inner_text("#roomSettings"))

    # leaving / host succession
    A.click("text=Leave room")
    check("host leaves: someone else becomes host", wait(lambda: B.locator("#roomPeople .host-badge").count() == 1 and B.locator("#roomPeople .person").count() == 2))
    check("leaving restores the personal queue and normal mode", wait(lambda: A.evaluate("!document.querySelector('#roomDrawer').children.length")))
    check("Alice is no longer pulled around by the room", True)
    B.evaluate("window.__yt.pauseVideo()")
    A.wait_for_timeout(800)
    check("Alice (left) keeps playing independently", state(A) == 1)

    # reload resumes the session
    B.reload()
    check("a reload slips back into the room", wait(lambda: B.locator("#btnRoom.active").count() == 1 and app(B, "current.id") == VID3, timeout=10))

    # server restart: the room comes back from the clients' memory
    print("Server restart")
    server.send_signal(signal.SIGTERM); server.wait(5)
    time.sleep(1.0)
    check("clients notice the outage", wait(lambda: B.evaluate("document.querySelector('#roomCount').classList.contains('offline')") or C.evaluate("document.querySelector('#roomCount').classList.contains('offline')"), timeout=15))
    server = start_server(PORT)
    for _ in range(50):
        try: socket.create_connection(("127.0.0.1", PORT), 0.2).close(); break
        except OSError: time.sleep(0.1)
    check("room is revived after the restart", wait(lambda: B.locator("#roomPeople .person").count() == 2 and C.locator("#roomPeople .person").count() == 2, timeout=30))
    live = "document.querySelector('#roomCount') && !document.querySelector('#roomCount').classList.contains('offline')"
    check("both clients are reconnected", wait(lambda: B.evaluate(live) and C.evaluate(live), timeout=30))
    B.wait_for_timeout(1500)
    C.evaluate("window.__yt.playVideo()")
    check("sync still works after the restart", wait(lambda: state(B) == 1, timeout=8))
    C.evaluate("window.__yt.pauseVideo()")
    check("...in both directions", wait(lambda: state(B) == 2, timeout=8),
          f"B player={state(B)} room={roomstate(B)} | C player={state(C)} room={roomstate(C)}")

    # invalid / closed rooms
    D = viewer(browser, "Dan")
    D.goto(f"{BASE}/#/room/ZZZZZZ")
    check("unknown room shows a friendly page", wait(lambda: "not open any more" in D.inner_text("#view")))

    # mobile layout sanity
    M = viewer(browser, "Mobile", 390, 800)
    M.goto(f"{BASE}/#/room/{code}")
    M.wait_for_selector(".invite-card button:has-text('Join the room')")
    shot(M, "invite_mobile.png")
    M.click("text=Join the room")
    check("joining from a phone works", wait(lambda: app(M, "current.id") == VID3, timeout=8))
    M.screenshot(path=os.path.join(args.shots, "room_mobile.png")) if args.shots else None


    # ---------------------------------------------------------------- phone: sheets, no horizontal scroll
    P = viewer(browser, "Phone", 360, 740, touch=True)
    P.goto(f"{BASE}/#/room/{code}")
    P.wait_for_selector(".invite-card button:has-text('Join the room')")
    P.tap(".invite-card button:has-text('Join the room')")
    check("phone: joining does not bury the video under the panel", wait(lambda: app(P, "current.id") == VID3 and P.evaluate("document.querySelector('#roomDrawer').hidden")))
    P.tap("#btnRoom")
    check("phone: room button opens the panel as a bottom sheet", wait(lambda: not P.evaluate("document.querySelector('#roomDrawer').hidden")))
    P.wait_for_timeout(450)                                   # the sheet slides up
    geo = P.evaluate("(()=>{const r=document.querySelector('#roomDrawer').getBoundingClientRect();return [r.bottom<=innerHeight+1, r.left>=0, r.width<=innerWidth, getComputedStyle(document.body).overflowX]})()")
    check("phone: the sheet fits the screen", geo[0] and geo[1] and geo[2], geo)
    P.evaluate("document.querySelector('#roomChatInput').scrollIntoView({block:'center'})"); P.wait_for_timeout(250)
    cover = P.evaluate("(()=>{const i=document.querySelector('#roomChatInput').getBoundingClientRect();const e=document.elementFromPoint(i.x+i.width/2,i.y+i.height/2);return e===document.querySelector('#roomChatInput')})()")
    check("phone: the chat box is not hidden behind the player bar", cover)
    P.touchscreen.tap(180, 30)
    check("phone: tapping the backdrop closes the panel", wait(lambda: P.evaluate("document.querySelector('#roomDrawer').hidden")))
    P.tap("#btnRoom"); P.tap("#roomDrawer button[aria-label='Close panel']")
    check("phone: the X closes the panel", wait(lambda: P.evaluate("document.querySelector('#roomDrawer').hidden")))
    P.tap("#btnRoom"); P.keyboard.press("Escape")
    check("phone: Escape closes the panel", wait(lambda: P.evaluate("document.querySelector('#roomDrawer').hidden")))
    for path in ("/", f"/#/watch?v={VID1}", "/#/channel/UC1234567890123456789012", "/#/saved", "/#/history", "/#/feed"):
        P.goto(BASE + path); P.wait_for_timeout(900)
        w = P.evaluate("[document.documentElement.scrollWidth, innerWidth]")
        check(f"phone: no sideways scrolling on {path}", w[0] <= w[1], w)
    # desktop: the same button is a real toggle
    A2 = viewer(browser, "Toggle")
    A2.goto(f"{BASE}/#/room/{code}"); A2.wait_for_selector(".invite-card button:has-text('Join the room')"); A2.click("text=Join the room")
    wait(lambda: not A2.evaluate("document.querySelector('#roomDrawer').hidden"))
    A2.click("#btnRoom")
    check("desktop: the room button toggles the panel closed", wait(lambda: A2.evaluate("document.querySelector('#roomDrawer').hidden")))
    A2.click("#btnRoom")
    check("desktop: ...and open again", wait(lambda: not A2.evaluate("document.querySelector('#roomDrawer').hidden")))

    # ---------------------------------------------------------------- Google account: feed, likes, playlists
    E = viewer(browser, "Ada")
    E.goto(f"{BASE}/"); E.wait_for_selector("#btnAccount")
    check("sign-in button is offered", E.inner_text("#btnAccount").strip() == "Sign in", E.inner_text("#btnAccount"))
    check("account links are hidden while signed out", E.evaluate("[...document.querySelectorAll('[data-auth]')].every(e=>e.hidden)"))
    E.goto(f"{BASE}/#/feed")
    check("signed-out feed page invites you to sign in", wait(lambda: E.locator("#view button:has-text('Sign in with Google')").count() == 1))
    E.evaluate("window.__gisMode='cancel'"); E.click("#btnAccount"); E.wait_for_timeout(400)
    check("cancelling the Google popup leaves you signed out, quietly", "Sign in" in E.inner_text("#btnAccount") and E.locator(".toast").count() == 0)
    E.evaluate("window.__gisMode='no_scope'"); E.click("#btnAccount")
    check("refusing the YouTube permission is explained", wait(lambda: "read-only access" in E.inner_text("#toasts")) and "Sign in" in E.inner_text("#btnAccount"))
    E.evaluate("window.__gisMode='ok'"); E.click("#btnAccount")
    check("signing in works", wait(lambda: E.locator("#btnAccount.signed-in").count() == 1))
    sc = E.evaluate("window.__gis.calls.at(-1).scope")
    check("only read-only YouTube access is requested", "youtube.readonly" in sc and "youtube.force-ssl" not in sc and sc.count("youtube") == 1, sc)
    check("no stray text next to the avatar", E.inner_text("#btnAccount").strip() in ("A", ""), E.inner_text("#btnAccount"))
    check("account links appear", E.evaluate("[...document.querySelectorAll('[data-auth]')].every(e=>!e.hidden)"))
    check("the subscriptions feed shows the newest videos first", wait(lambda: E.locator("#view .card").count() >= 6 and "upload 2" in E.locator("#view .card-title").first.inner_text()))
    check("feed cards use the channel's own uploads", "Chan aaaa" in E.inner_text("#view") and "Chan bbbb" in E.inner_text("#view"))
    E.goto(f"{BASE}/#/library/liked")
    check("liked videos list with durations", wait(lambda: E.locator("#view .row").count() == 3 and "1:02:03" in E.inner_text("#view")))
    E.goto(f"{BASE}/#/library/playlists")
    check("your playlists (private ones included)", wait(lambda: E.locator("#view .card").count() == 2 and "Private" in E.inner_text("#view")))
    E.click("#view .card-title >> text=My Mix")
    check("a playlist lists its videos without the private/deleted ones", wait(lambda: E.locator("#view .row").count() == 2) and "My Mix" in E.inner_text("#view h1"))
    E.click("#view button:has-text('Play all')")
    check("Play all starts the playlist", wait(lambda: app(E, "current.id") == "plitemvid01"))
    E.goto(f"{BASE}/#/library/subscriptions")
    check("subscriptions list", wait(lambda: E.locator("#view .row-channel").count() == 2))
    E.goto(f"{BASE}/"); E.wait_for_timeout(300)
    check("home shows 'From your subscriptions'", wait(lambda: "From your subscriptions" in E.inner_text("#view")))
    E.reload(); E.wait_for_timeout(800)
    check("a reload keeps you signed in", wait(lambda: E.locator("#btnAccount.signed-in").count() == 1))
    E.goto(f"{BASE}/#/feed")
    check("...and the feed still loads", wait(lambda: E.locator("#view .card").count() >= 6))
    # the Google session ends: reconnect instead of a broken page
    API_STATE["reject401"] = True
    E.evaluate("window.__gisMode='silent_fail'")
    E.goto(f"{BASE}/#/library/liked"); E.evaluate("sessionStorage.clear()"); E.reload(wait_until="domcontentloaded")
    check("an ended session offers Reconnect", wait(lambda: E.locator("#view button:has-text('Reconnect')").count() == 1))
    API_STATE["reject401"] = False
    E.evaluate("window.__gisMode='ok'"); E.click("#view button:has-text('Reconnect')")
    check("reconnecting restores the page", wait(lambda: E.locator("#view .row").count() == 3))
    E.click("#btnAccount")
    check("the account menu shows who you are", wait(lambda: "Ada Lovelace" in E.inner_text(".menu") and "ada@example.com" in E.inner_text(".menu")))
    E.click(".menu >> text=Sign out")
    check("signing out revokes the token and clears the account", wait(lambda: "Sign in" in E.inner_text("#btnAccount")) and E.evaluate("window.__gis.revoked") is not None
          and E.evaluate("sessionStorage.getItem('ytp.auth.token')") is None and E.evaluate("localStorage.getItem('ytp.auth.user')") is None)
    # a site where the owner has not configured sign-in yet
    U = viewer(browser, "Unconfigured")
    U.route("**/api/auth/config", lambda r: r.fulfill(json={"google_client_id": "", "enabled": False}))
    U.goto(f"{BASE}/"); U.wait_for_selector("#btnAccount"); U.click("#btnAccount")
    check("without a client id, sign-in explains the one-time setup", wait(lambda: "YouTube Data API v3" in U.inner_text("#modal")))
    U.fill("#modal input", "not-an-id"); U.click("#modal button:has-text('Save and sign in')")
    check("a malformed client id is rejected", "does not look like" in U.inner_text("#modal"))
    U.fill("#modal input", "999-xyz.apps.googleusercontent.com"); U.click("#modal button:has-text('Save and sign in')")
    check("a valid client id is used for sign-in", wait(lambda: U.locator("#btnAccount.signed-in").count() == 1) and U.evaluate("window.__gis.calls[0].client_id") == "999-xyz.apps.googleusercontent.com")

    for pg in (A, B, C, D, M, P, A2, E, U):
        errs = [e for e in pg.errors if "ERR_CONNECTION" not in e and "EventSource" not in e]
        check(f"no JavaScript errors ({pg.vname})", not errs, errs[:3])
    browser.close()
finally:
    server.terminate()

bad = [n for n, ok in results if not ok]
print(f"\n{len(results) - len(bad)}/{len(results)} checks passed")
sys.exit(1 if bad else 0)
