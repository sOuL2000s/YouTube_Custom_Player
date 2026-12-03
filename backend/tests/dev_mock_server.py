"""Run the real server with the fake yt-dlp (no network): python backend/tests/dev_mock_server.py [port]"""
import os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))
import fake_ytdlp
fake_ytdlp.install()
if len(sys.argv) > 1:
    os.environ["PORT"] = sys.argv[1]
import server


def _fake_feed(channel_id):
    """Offline stand-in for YouTube's public channel RSS: three videos per channel, deterministic ids."""
    import hashlib
    entries = []
    for i in range(3):
        vid = hashlib.sha1(f"{channel_id}{i}".encode()).hexdigest()[:11]
        entries.append(f'<entry><yt:videoId>{vid}</yt:videoId><title>{channel_id[2:6]} upload {i}</title>'
                       f'<author><name>Chan {channel_id[2:6]}</name></author><published>2025-0{i + 1}-15T10:00:00+00:00</published>'
                       f'<media:group><media:community><media:statistics views="{100 * (i + 1)}"/></media:community></media:group></entry>')
    return ('<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015" '
            'xmlns:media="http://search.yahoo.com/mrss/"><title>x</title>' + "".join(entries) + '</feed>').encode()


server.FEEDS.set_fetch(_fake_feed)
server.main()
