"""ICE servers (STUN / TURN) handed to browsers for voice, video and screen sharing.

Browsers connect to each other directly (WebRTC). A STUN server only helps them discover their public address;
roughly one connection in ten additionally needs a TURN *relay* (strict corporate / mobile networks). Without TURN
those people simply cannot hear/see each other, everything else (synced video, chat, whiteboard) still works.

Configure with environment variables (all optional):
    STUN_URLS        comma separated, default: two public Google STUN servers
    TURN_URLS        comma separated turn:/turns: URLs of your TURN server
    TURN_USERNAME / TURN_CREDENTIAL      a static login for that server, or
    TURN_SECRET      coturn "use-auth-secret": short-lived credentials are generated per request (recommended)
    TURN_TTL         lifetime of generated credentials in seconds (default 43200)
"""
import base64
import hashlib
import hmac
import os
import re
import time

DEFAULT_STUN = "stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302"
_URL = re.compile(r"^(stuns?|turns?):[A-Za-z0-9._\-\[\]:%]+(\?transport=(udp|tcp))?$")


def _urls(raw):
    return [u for u in (x.strip() for x in (raw or "").split(",")) if _URL.match(u)]


def ice_servers(env=None, now=None):
    env = os.environ if env is None else env
    servers = []
    stun = _urls(env.get("STUN_URLS", DEFAULT_STUN))
    if stun:
        servers.append({"urls": stun})
    turn = _urls(env.get("TURN_URLS", ""))
    turn = [u for u in turn if u.startswith(("turn:", "turns:"))]
    if turn:
        secret = env.get("TURN_SECRET", "").strip()
        if secret:
            ttl = int(env.get("TURN_TTL", "43200") or 43200)
            username = str(int((now or time.time())) + ttl)
            credential = base64.b64encode(hmac.new(secret.encode(), username.encode(), hashlib.sha1).digest()).decode()
            servers.append({"urls": turn, "username": username, "credential": credential})
        elif env.get("TURN_USERNAME") and env.get("TURN_CREDENTIAL"):
            servers.append({"urls": turn, "username": env["TURN_USERNAME"], "credential": env["TURN_CREDENTIAL"]})
    return {"iceServers": servers, "relay": any("username" in s for s in servers)}
