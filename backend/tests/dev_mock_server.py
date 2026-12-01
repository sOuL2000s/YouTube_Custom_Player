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
server.main()
