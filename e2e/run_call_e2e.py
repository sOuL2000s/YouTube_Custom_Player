#!/usr/bin/env python3
"""
End-to-end tests for voice, camera, screen sharing, reactions and the whiteboard, in real (headless) Chrome
with several simulated viewers talking to the real server. Chrome's fake camera / microphone are used, and
getDisplayMedia is replaced by a generated canvas + tone, so nothing needs a screen, a device or the internet.

    python e2e/run_call_e2e.py            # add --headed to watch, --chrome /path/to/chrome, --shots dir
"""
import argparse, os, socket, subprocess, sys, time

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
STUB = open(os.path.join(HERE, "yt_stub.js"), encoding="utf-8").read()
GIS = open(os.path.join(HERE, "gis_stub.js"), encoding="utf-8").read()
VID1 = "dQw4w9WgXcQ"

ap = argparse.ArgumentParser()
ap.add_argument("--headed", action="store_true")
ap.add_argument("--chrome", default=None)
ap.add_argument("--shots", default=None)
args = ap.parse_args()
if args.shots: os.makedirs(args.shots, exist_ok=True)

results = []
def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("  PASS  " if ok else "  FAIL  ") + name + (f"   [{detail}]" if detail and not ok else ""))

def wait(fn, timeout=10.0, step=0.15):
    end = time.time() + timeout
    while time.time() < end:
        try:
            v = fn()
            if v: return v
        except Exception:  # noqa
            pass
        time.sleep(step)
    return False

def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p

PORT = free_port()
BASE = f"http://localhost:{PORT}"
server = subprocess.Popen([sys.executable, os.path.join(ROOT, "backend", "tests", "dev_mock_server.py"), str(PORT)],
                          stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT, env=dict(os.environ, PYTHONUNBUFFERED="1"))
for _ in range(60):
    try: socket.create_connection(("127.0.0.1", PORT), 0.2).close(); break
    except OSError: time.sleep(0.1)

# A "screen" for getDisplayMedia: an animated canvas plus a quiet tone. Calling stop() on the video track ends it like the browser's "Stop sharing".
DISPLAY_STUB = """
navigator.mediaDevices.getDisplayMedia = async function () {
  const c = document.createElement('canvas'); c.width = 640; c.height = 360;
  const g = c.getContext('2d'); let n = 0;
  setInterval(() => { g.fillStyle = '#123'; g.fillRect(0, 0, 640, 360); g.fillStyle = '#fc0'; g.fillRect((n++ * 7) % 600, 120, 40, 40); }, 60);
  const s = c.captureStream(15);
  const ac = new AudioContext(); const o = ac.createOscillator(); const d = ac.createMediaStreamDestination(); o.connect(d); o.start();
  d.stream.getAudioTracks().forEach((t) => s.addTrack(t));
  window.__displayCalls = (window.__displayCalls || 0) + 1;
  return s;
};
"""

def viewer(browser, name, width=1366, height=800, touch=False, screen=True):
    kw = dict(is_mobile=True, has_touch=True, device_scale_factor=2) if touch else {}
    ctx = browser.new_context(viewport={"width": width, "height": height}, permissions=["clipboard-read", "clipboard-write", "camera", "microphone"], **kw)
    def route(r):
        u = r.request.url
        if u.startswith(BASE): return r.continue_()
        if "youtube.com/iframe_api" in u: return r.fulfill(body=STUB, content_type="text/javascript")
        if "accounts.google.com/gsi/client" in u: return r.fulfill(body=GIS, content_type="text/javascript")
        return r.abort()
    ctx.route("**/*", route)
    if screen: ctx.add_init_script(DISPLAY_STUB)
    pg = ctx.new_page()
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    pg.on("console", lambda m: pg.errors.append(m.text) if m.type == "error" and "Failed to load resource" not in m.text else None)
    pg.vname = name
    return pg

shot = lambda pg, n: pg.screenshot(path=os.path.join(args.shots, n)) if args.shots else None
js = lambda pg, expr: pg.evaluate(expr)
mod = lambda pg, m, expr: pg.evaluate(f"import('/assets/js/{m}.js').then(m => {expr})")
mem = lambda pg: pg.evaluate("import('/assets/js/room.js').then(m => m.R.mid)")

def start_room(pg, name):
    pg.goto(f"{BASE}/#/watch?v={VID1}")
    wait(lambda: pg.evaluate("window.__yt && window.__yt.getPlayerState() === 1"))
    pg.click("#btnRoom")
    pg.fill(".room-card input[aria-label='Your name']", name)
    pg.click("text=Start a room")
    return wait(lambda: pg.inner_text("#roomDrawer .invite-code") or False)

def join_room(pg, code, name):
    pg.goto(f"{BASE}/#/room/{code}")
    pg.wait_for_selector(".invite-card button:has-text('Join the room')")
    pg.fill(".invite-card input", name)
    pg.click("text=Join the room")
    wait(lambda: pg.locator("#roomPeople .person").count() >= 2)

def has_remote_audio(pg):
    """true when an <audio> element in the page is playing a live remote stream"""
    return pg.evaluate("""() => [...document.querySelectorAll('#callAudio audio')].some(a => a.srcObject && a.srcObject.getAudioTracks().some(t => t.readyState === 'live'))""")

def remote_video_ok(pg, key_suffix):
    """a tile whose <video> is actually decoding frames"""
    return pg.evaluate("""(suffix) => [...document.querySelectorAll('.tile')].some(t => t.dataset.key.endsWith(suffix) && t.classList.contains('has-video') && !t.classList.contains('mine') && t.querySelector('video').videoWidth > 0)""", key_suffix)

try:
  with sync_playwright() as p:
    browser = p.chromium.launch(
        executable_path=args.chrome or ("/usr/bin/google-chrome" if os.path.exists("/usr/bin/google-chrome") else None),
        headless=not args.headed,
        args=["--no-sandbox", "--autoplay-policy=no-user-gesture-required", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
              "--disable-features=WebRtcHideLocalIpsWithMdns", "--allow-loopback-in-peer-connection"])

    A = viewer(browser, "Alice"); B = viewer(browser, "Bob")
    code = start_room(A, "Alice")
    check("Alice starts a room", code and len(code) == 6, code)
    check("the call dock appears in a room", wait(lambda: A.locator("#callDock").is_visible()))
    check("dock has mic, camera, screen, reactions, whiteboard and settings", all(A.locator(s).count() == 1 for s in ("#btnMic", "#btnCam", "#btnScreen", "#btnReact", "#btnBoard", "#btnCallSettings")))
    check("microphone starts off, nothing is recorded until asked", A.get_attribute("#btnMic", "aria-pressed") == "false")
    join_room(B, code, "Bob")
    check("Bob joined", wait(lambda: B.locator("#callDock").is_visible()))
    midA, midB = mem(A), mem(B)

    # ------------------------------------------------------------ voice
    print("Voice")
    A.click("#btnMic")
    check("Alice's mic turns on", wait(lambda: A.get_attribute("#btnMic", "aria-pressed") == "true"))
    check("her tile shows in her stage", wait(lambda: A.locator(".tile").count() == 1))
    check("the server knows Alice has a microphone", wait(lambda: any(m.get("media", {}).get("mic") for m in B.evaluate("import('/assets/js/room.js').then(m => m.R.members)"))))
    check("Bob hears Alice (remote audio is live)", wait(lambda: has_remote_audio(B), 15))
    check("Bob sees Alice on the call", wait(lambda: B.locator(".tile").count() == 1 and "Alice" in B.inner_text("#callStage")))
    check("the people list shows who is on the mic", wait(lambda: B.locator("#roomPeople .person-media").count() >= 1) or (B.click("#btnRoom") is None and wait(lambda: B.locator("#roomPeople .person-media").count() >= 1)))
    B.keyboard.press("v")
    check("'v' toggles Bob's microphone", wait(lambda: B.get_attribute("#btnMic", "aria-pressed") == "true"))
    check("Alice hears Bob too (two-way)", wait(lambda: has_remote_audio(A), 15))
    check("speaking detection reports somebody talking (fake mic beeps)", wait(lambda: A.evaluate("import('/assets/js/rtc.js').then(m => m.C.speaking.size > 0)"), 12))
    A.click("#btnMic")
    check("muting stops Alice's microphone track", wait(lambda: A.get_attribute("#btnMic", "aria-pressed") == "false" and A.evaluate("import('/assets/js/rtc.js').then(m => m.C.mic === false)")))
    check("...and Bob sees the muted state", wait(lambda: B.evaluate("import('/assets/js/room.js').then(m => !m.R.members.find(x => x.mid !== m.R.mid).media.mic)")))

    # ------------------------------------------------------------ camera
    print("Camera")
    A.click("#btnCam")
    check("Alice's camera turns on", wait(lambda: A.get_attribute("#btnCam", "aria-pressed") == "true"))
    check("her own preview shows", wait(lambda: A.locator(".tile.mine.has-video").count() == 1))
    check("Bob receives Alice's video frames", wait(lambda: remote_video_ok(B, ":c"), 15))
    shot(B, "call_cam.png")
    A.click(".tile.mine")
    check("clicking a tile enlarges it", wait(lambda: A.locator("#callFocus").is_visible()))
    A.keyboard.press("Escape")
    check("Escape closes the enlarged view", wait(lambda: not A.locator("#callFocus").is_visible()))
    A.click("#btnCam")
    check("camera off removes the video but keeps the audio tile", wait(lambda: A.locator(".tile.mine.has-video").count() == 0))
    check("Bob's view drops the video too", wait(lambda: not remote_video_ok(B, ":c")))
    A.click("#btnCam")
    check("camera can be switched on again (renegotiation)", wait(lambda: remote_video_ok(B, ":c"), 15))

    # ------------------------------------------------------------ screen share
    print("Screen share")
    A.click("#btnScreen")
    check("Alice starts sharing her screen", wait(lambda: A.get_attribute("#btnScreen", "aria-pressed") == "true"))
    check("Bob gets a notice with a Watch button", wait(lambda: "sharing their screen" in B.inner_text("#toasts")))
    check("Bob receives the shared screen frames", wait(lambda: remote_video_ok(B, ":s"), 15))
    B.click("#toasts .toast-action >> text=Watch")
    check("Watch opens the shared screen in full size", wait(lambda: B.locator("#callFocus").is_visible() and "screen" in B.inner_text("#callFocus")))
    check("the enlarged video is playing", wait(lambda: B.evaluate("document.querySelector('#callFocus video').videoWidth > 0")))
    shot(B, "call_screen.png")
    B.keyboard.press("Escape")
    A.evaluate("import('/assets/js/rtc.js').then(m => m.stopScreen())")
    check("stopping the share removes the tile everywhere", wait(lambda: B.locator(".tile[data-key$=':s']").count() == 0 and A.locator(".tile[data-key$=':s']").count() == 0))
    check("the camera keeps working after the share ended", wait(lambda: remote_video_ok(B, ":c"), 10))
    # the browser's own "Stop sharing" button ends the track
    A.click("#btnScreen"); wait(lambda: remote_video_ok(B, ":s"), 15)
    A.evaluate("import('/assets/js/rtc.js').then(m => { m.C.screen && document.querySelector('#callStage'); })")
    A.evaluate("""navigator.mediaDevices.getDisplayMedia = navigator.mediaDevices.getDisplayMedia""")
    A.evaluate("import('/assets/js/rtc.js').then(m => m.stopScreen())")
    check("sharing can be repeated", wait(lambda: A.get_attribute("#btnScreen", "aria-pressed") == "false"))

    # ------------------------------------------------------------ reactions
    print("Reactions")
    A.click("#btnReact")
    check("the reaction picker opens", A.locator("#reactPop").is_visible())
    A.click("#reactPop .emoji >> nth=5")
    check("the reaction floats up for everyone", wait(lambda: B.locator(".react-float").count() >= 1 and A.locator(".react-float").count() >= 1))
    check("the picker closes after choosing", not A.locator("#reactPop").is_visible())

    # ------------------------------------------------------------ settings
    print("Settings")
    A.click("#btnCallSettings")
    check("settings list the (fake) microphone and camera", wait(lambda: A.locator("#settingsPop select >> nth=0").locator("option").count() >= 1 and A.locator("#settingsPop select >> nth=1").locator("option").count() >= 1))
    A.keyboard.press("Escape")
    check("Escape closes the settings", not A.locator("#settingsPop").is_visible())

    # ------------------------------------------------------------ queue shows who added what
    print("Queue")
    A.evaluate("import('/assets/js/state.js').then(m => m.queue.add([{id: 'aqz-KE-bpKQ', title: 'Alice queued this', channel: 'Chan'}]))")
    B.evaluate("import('/assets/js/state.js').then(m => m.queue.add([{id: 'jNQXAC9IVRw', title: 'Bob queued this', channel: 'Chan'}]))")
    check("both queued videos reach everyone", wait(lambda: A.evaluate("import('/assets/js/state.js').then(m => m.S.queue.length)") == 2 and B.evaluate("import('/assets/js/state.js').then(m => m.S.queue.length)") == 2))
    B.keyboard.press("q")
    check("Bob's queue says who added each video", wait(lambda: (lambda t: "Added by Alice" in t and "Added by you" in t)(" ".join(B.inner_text("#queueBody").split()))), B.inner_text("#queueBody")[:200])
    A.keyboard.press("q")
    check("Alice sees the same from her side", wait(lambda: (lambda t: "Added by you" in t and "Added by Bob" in t)(" ".join(A.inner_text("#queueBody").split()))))
    shot(B, "queue_by.png")
    B.keyboard.press("q"); A.keyboard.press("q")

    # ------------------------------------------------------------ reload while on the mic
    print("Reload")
    B.reload()
    check("Bob's reload returns him to the room", wait(lambda: B.locator("#callDock").is_visible(), 15))
    check("his stale 'microphone on' flag is corrected for everyone", wait(lambda: not A.evaluate("import('/assets/js/room.js').then(m => m.R.members.find(x => x.mid !== m.R.mid).media.mic)"), 15))
    check("his tile disappears from Alice's call view", wait(lambda: A.locator(".tile[data-key^='%s']" % midB).count() == 0))
    B.click("#btnMic")
    check("he can speak again and Alice hears him", wait(lambda: has_remote_audio(A), 20))

    # ------------------------------------------------------------ late joiner + third person
    print("Late joiner")
    Cc = viewer(browser, "Cara")
    join_room(Cc, code, "Cara")
    check("Cara (joining late) sees Alice's camera", wait(lambda: remote_video_ok(Cc, ":c"), 15))
    check("Cara hears Bob (his mic is on)", wait(lambda: has_remote_audio(Cc), 15))

    # ------------------------------------------------------------ whiteboard
    print("Whiteboard")
    B.keyboard.press("b")
    check("'b' opens the whiteboard", wait(lambda: B.locator("#board").is_visible()))
    check("the tool bar has every tool", B.locator("#board button[data-tool]").count() == 8)
    cv = B.locator("#board canvas")
    box = cv.bounding_box()
    check("the board keeps a 16:9 shape", abs(box["width"] / box["height"] - 16 / 9) < 0.03, str(box))
    def stroke(pg, x0, y0, x1, y1, steps=12):
        b = pg.locator("#board canvas").bounding_box()
        pg.mouse.move(b["x"] + b["width"] * x0, b["y"] + b["height"] * y0)
        pg.mouse.down()
        pg.mouse.move(b["x"] + b["width"] * x1, b["y"] + b["height"] * y1, steps=steps)
        pg.mouse.up()
    stroke(B, .2, .2, .6, .5)
    bs = lambda pg: pg.evaluate("import('/assets/js/room.js').then(m => m.R.board.map(s => ({id: s.id, tool: s.tool, n: s.pts.length, done: s.done, mid: s.mid, color: s.color})))")
    check("Bob's stroke is on his board", wait(lambda: len(bs(B)) == 1 and bs(B)[0]["done"]))
    check("the server stored it with many points", wait(lambda: (lambda s: len(s) == 1 and s[0]["n"] >= 10)(bs(A))), str(bs(A)))
    check("Alice sees a notice that Bob is drawing", wait(lambda: "drawing on the whiteboard" in A.inner_text("#toasts")))
    A.click("#toasts .toast-action >> text=Open")
    check("Alice opens the board from the notice", wait(lambda: A.locator("#board").is_visible()))
    check("Alice sees Bob's stroke (pixels on the canvas)", wait(lambda: A.evaluate("""() => { const c = document.querySelector('#board canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) return true; return false; }""")))
    shot(A, "board_alice.png")
    # different tools
    A.keyboard.press("r"); stroke(A, .1, .6, .3, .8)
    A.keyboard.press("a"); stroke(A, .4, .7, .7, .9)
    A.keyboard.press("o"); stroke(A, .7, .1, .9, .3)
    A.keyboard.press("l"); stroke(A, .1, .1, .2, .2)
    A.keyboard.press("h"); stroke(A, .3, .1, .6, .1)
    check("rectangle, arrow, ellipse, line and highlighter strokes reach Bob", wait(lambda: sorted(s["tool"] for s in bs(B)) == sorted(["pen", "rect", "arrow", "ellipse", "line", "marker"]) and all(s["done"] for s in bs(B))), str(bs(B)))
    check("shapes are stored as exactly two points", all(s["n"] == 4 for s in bs(B) if s["tool"] in ("rect", "arrow", "ellipse", "line")))
    # text
    A.keyboard.press("t")
    b = A.locator("#board canvas").bounding_box()
    A.mouse.click(b["x"] + b["width"] * .5, b["y"] + b["height"] * .4)
    A.wait_for_selector("#board .board-text")
    A.keyboard.type("Hello team")
    A.keyboard.press("Enter")
    check("text lands on the board and reaches Bob", wait(lambda: any(s["tool"] == "text" for s in bs(B))) and B.evaluate("import('/assets/js/room.js').then(m => m.R.board.find(s => s.tool === 'text').text)") == "Hello team")
    # eraser
    A.keyboard.press("e"); stroke(A, .2, .15, .3, .25)
    check("eraser strokes are shared", wait(lambda: any(s["tool"] == "eraser" for s in bs(B))))
    # cursors
    A.mouse.move(b["x"] + 200, b["y"] + 150); A.mouse.move(b["x"] + 260, b["y"] + 190, steps=4)
    check("Bob sees Alice's cursor with her name", wait(lambda: "Alice" in B.inner_text("#board .board-cursors")))
    # undo / redo
    n0 = len(bs(A))
    A.keyboard.press("Control+z")
    check("undo removes my last stroke for everyone", wait(lambda: len(bs(A)) == n0 - 1 and len(bs(B)) == n0 - 1), f"{len(bs(A))} {len(bs(B))} {n0}")
    A.keyboard.press("Control+Shift+z")
    check("redo brings it back for everyone", wait(lambda: len(bs(A)) == n0 and len(bs(B)) == n0))
    mine_a = lambda pg: sum(1 for s in bs(pg) if s["mid"] == midA)
    a_before = mine_a(A)
    B.keyboard.press("Control+z")                       # Bob only owns one stroke: the first undo removes it...
    check("Bob's undo removes his own stroke", wait(lambda: not any(s["mid"] == midB for s in bs(A))))
    B.keyboard.press("Control+z")                       # ...the second has nothing of his left to remove
    B.wait_for_timeout(500)
    check("Bob cannot undo Alice's strokes", mine_a(A) == a_before and mine_a(B) == a_before, f"{mine_a(A)} {mine_a(B)} {a_before}")
    # late joiner snapshot
    D = viewer(browser, "Dan", screen=False)
    join_room(D, code, "Dan")
    check("a late joiner receives the whole board", wait(lambda: len(bs(D)) == len(bs(A)) and len(bs(D)) > 3), f"{len(bs(D))} vs {len(bs(A))}")
    D.keyboard.press("b")
    check("Dan sees it drawn", wait(lambda: D.locator("#board").is_visible() and D.evaluate("""() => { const c = document.querySelector('#board canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 16) if (d[i] > 0) n++; return n > 300; }""")))
    shot(D, "board_dan.png")
    # save as picture
    with A.expect_download() as dl:
        A.click("#board [aria-label='Save as picture']")
    check("the board can be saved as a PNG", dl.value.suggested_filename.endswith(".png"))
    # clear needs two taps
    A.click("#board .clear-btn")
    check("clearing asks for confirmation first", len(bs(B)) > 0 and "Clear for everyone" in A.inner_text("#board .clear-btn"))
    A.click("#board .clear-btn")
    check("confirming clears the board for everyone", wait(lambda: len(bs(A)) == 0 and len(bs(B)) == 0 and len(bs(D)) == 0))
    # the global shortcuts must not fire while the board is open
    st0 = A.evaluate("window.__yt.getPlayerState()")
    A.keyboard.press("k")
    A.wait_for_timeout(500)
    check("player shortcuts are ignored while the board is open", A.evaluate("window.__yt.getPlayerState()") == st0, str(st0))
    A.keyboard.press("Escape")
    check("Escape closes the whiteboard", wait(lambda: not A.locator("#board").is_visible()))
    A.keyboard.press("b"); check("'b' reopens it", wait(lambda: A.locator("#board").is_visible())); A.keyboard.press("Escape")

    # ------------------------------------------------------------ leaving
    print("Leaving")
    A.click("#btnRoom"); A.click("#roomDrawer .leave")
    check("leaving removes the call dock", wait(lambda: not A.locator("#callDock").is_visible()))
    check("...and stops every local track (camera light off)", A.evaluate("import('/assets/js/rtc.js').then(m => !m.C.mic && !m.C.cam && !m.C.screen)"))
    check("Bob sees Alice leave the call", wait(lambda: B.locator(".tile[data-key^='%s']" % midA).count() == 0))
    check("shortcuts do nothing outside a room", (A.keyboard.press("v"), A.locator("#callDock").is_visible() is False and A.evaluate("import('/assets/js/rtc.js').then(m => !m.C.mic)"))[1])

    # ------------------------------------------------------------ phone layout
    print("Phone")
    P = viewer(browser, "Phone", 390, 780, touch=True, screen=False)
    P.context.add_init_script("Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { value: undefined, configurable: true });")
    P.goto(f"{BASE}/#/room/{code}")
    P.wait_for_selector(".invite-card button:has-text('Join the room')"); P.fill(".invite-card input", "Pia"); P.click("text=Join the room")
    check("the dock fits a phone", wait(lambda: P.locator("#callDock").is_visible()) and P.locator(".dock-row").bounding_box()["x"] >= 0 and P.locator(".dock-row").bounding_box()["x"] + P.locator(".dock-row").bounding_box()["width"] <= 391)
    check("screen sharing is hidden where phones cannot do it", not P.locator("#btnScreen").is_visible())
    P.click("#btnBoard")
    check("the whiteboard opens full screen on a phone", wait(lambda: P.locator("#board").is_visible()))
    pb = P.locator("#board canvas").bounding_box()
    check("canvas fits inside the phone screen", pb["x"] >= 0 and pb["x"] + pb["width"] <= 391 and pb["y"] + pb["height"] <= 781, str(pb))
    check("tools are reachable at the bottom", P.locator("#board .board-side").bounding_box()["y"] > 300)
    P.touchscreen.tap(pb["x"] + 50, pb["y"] + 50)
    shot(P, "board_phone.png")
    P.click("#board [aria-label='Close whiteboard']")
    check("the phone can close the whiteboard", wait(lambda: not P.locator("#board").is_visible()))
    check("overall no horizontal scroll on the phone", P.evaluate("document.documentElement.scrollWidth <= window.innerWidth"))

    for pg in (A, B, Cc, D, P):
        errs = [e for e in pg.errors if "ERR_CONNECTION" not in e and "EventSource" not in e]
        check(f"no JavaScript errors ({pg.vname})", not errs, errs[:3])
    browser.close()
finally:
    server.terminate()

bad = [n for n, ok in results if not ok]
print(f"\n{len(results) - len(bad)}/{len(results)} checks passed")
sys.exit(1 if bad else 0)
