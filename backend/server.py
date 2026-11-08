import http.server
import socketserver
import urllib.parse
import json
import os
import re
import yt_dlp

PORT = int(os.environ.get("PORT", 8000))
DIRECTORY = os.path.dirname(os.path.abspath(__file__))
FRONTEND_DIR = os.path.abspath(os.path.join(DIRECTORY, '..', 'frontend'))

# Keywords that indicate a "same-song variant" rather than a genuinely different song.
VERSION_KEYWORDS = [
    'remix', 'cover', 'karaoke', 'instrumental', 'slowed', 'reverb',
    '8d', 'nightcore', 'extended', 'edit', 'live', 'acoustic version',
    'sped up', 'speed up', 'lofi version', 'reprise', 'mashup',
]

# Matches list= anywhere in the URL
PLAYLIST_PATTERN = re.compile(r'[?&]list=([A-Za-z0-9_-]+)', re.IGNORECASE)

# Matches single-video URLs: watch?v=, youtu.be/, embed/, v/, shorts/
VIDEO_PATTERN = re.compile(
    r'(?:youtube\.com/(?:watch\?(?:.*&)?v=|embed/|v/|shorts/)|youtu\.be/)([A-Za-z0-9_-]{11})',
    re.IGNORECASE
)


def is_version_like(title):
    """Return True if the title looks like a variant of an existing song."""
    if not title:
        return False
    t = title.lower()
    return any(kw in t for kw in VERSION_KEYWORDS)


def extract_playlist_id(url):
    """Return the playlist ID if the URL is a playlist URL, else None."""
    if not url:
        return None
    m = PLAYLIST_PATTERN.search(url)
    return m.group(1) if m else None


def extract_video_id(url):
    """Return the video ID if the URL points to a single YouTube video, else None."""
    if not url:
        return None
    m = VIDEO_PATTERN.search(url)
    return m.group(1) if m else None


class CustomHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        static_dir = FRONTEND_DIR if os.path.exists(FRONTEND_DIR) else DIRECTORY
        super().__init__(*args, directory=static_dir, **kwargs)

    def do_GET(self):
        parsed_url = urllib.parse.urlparse(self.path)
        path = parsed_url.path
        query_params = urllib.parse.parse_qs(parsed_url.query)

        if path == '/api/ping' or path == '/api/health':
            self.send_json_response({'status': 'ok', 'message': 'server is active'})
        elif path == '/api/search':
            self.handle_search(query_params)
        elif path == '/api/related':
            self.handle_related(query_params)
        elif path == '/api/playlist':
            self.handle_playlist(query_params)
        else:
            super().do_GET()

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.end_headers()

    def handle_search(self, params):
        q = params.get('q', [''])[0]
        if not q:
            self.send_json_response([])
            return

        # If user pasted a playlist URL, treat it as a playlist request
        if extract_playlist_id(q):
            self.handle_playlist(params)
            return

        # If user pasted a single video URL, return just that video
        video_id = extract_video_id(q)
        if video_id:
            self.handle_single_video(video_id)
            return

        ydl_opts = {
            'quiet': True,
            'extract_flat': True,
            'default_search': 'ytsearch10',
            'no_warnings': True
        }

        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                search_query = q if q.startswith(('http://', 'https://')) else f"ytsearch10:{q}"
                res = ydl.extract_info(search_query, download=False)

                results = []
                entries = res.get('entries', [res]) if 'entries' in res or 'id' in res else []

                for entry in entries:
                    if entry:
                        video_id = entry.get('id')
                        if not video_id:
                            continue

                        title = entry.get('title') or 'Unknown Title'
                        uploader = entry.get('uploader') or entry.get('channel') or 'YouTube'
                        duration = entry.get('duration')
                        thumbnail = f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"
                        results.append({
                            'id': video_id,
                            'title': title,
                            'uploader': uploader,
                            'duration': duration,
                            'thumbnail': thumbnail
                        })
                self.send_json_response(results)
        except Exception as e:
            print(f"Search error: {e}")
            self.send_json_response([], status=200)

    def handle_single_video(self, video_id):
        """Fetch metadata for a single video and return it as a one-item list."""
        ydl_opts = {
            'quiet': True,
            'extract_flat': True,
            'no_warnings': True,
        }
        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(
                    f"https://www.youtube.com/watch?v={video_id}", download=False
                )
                self.send_json_response([{
                    'id': video_id,
                    'title': info.get('title') or 'Unknown Title',
                    'uploader': info.get('uploader') or info.get('channel') or 'YouTube',
                    'duration': info.get('duration'),
                    'thumbnail': f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
                }])
        except Exception as e:
            print(f"Single video error: {e}")
            # Even if metadata fails, still return the video so the frontend can play it
            self.send_json_response([{
                'id': video_id,
                'title': 'YouTube Video',
                'uploader': 'YouTube',
                'duration': None,
                'thumbnail': f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
            }])

    def handle_playlist(self, params):
        """Extract all tracks from a YouTube playlist URL."""
        url = params.get('url', [''])[0] or params.get('q', [''])[0]
        playlist_id = extract_playlist_id(url)

        if not playlist_id:
            self.send_json_response({'error': 'Invalid playlist URL'}, status=400)
            return

        # Cap extraction so a 500-song playlist doesn't hang the request
        MAX_TRACKS = 100

        ydl_opts = {
            'quiet': True,
            'extract_flat': True,       # fast — no per-video API calls
            'no_warnings': True,
            'playlistend': MAX_TRACKS,
        }

        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                playlist_url = f"https://www.youtube.com/playlist?list={playlist_id}"
                res = ydl.extract_info(playlist_url, download=False)

                playlist_title = res.get('title') or 'YouTube Playlist'
                playlist_uploader = res.get('uploader') or res.get('channel') or 'YouTube'
                entries = res.get('entries') or []

                tracks = []
                for entry in entries:
                    if not entry:
                        continue
                    v_id = entry.get('id')
                    if not v_id:
                        continue
                    tracks.append({
                        'id': v_id,
                        'title': entry.get('title') or 'Unknown Title',
                        'uploader': entry.get('uploader') or entry.get('channel') or playlist_uploader,
                        'duration': entry.get('duration'),
                        'thumbnail': f"https://i.ytimg.com/vi/{v_id}/hqdefault.jpg",
                    })

                self.send_json_response({
                    'playlist_id': playlist_id,
                    'title': playlist_title,
                    'uploader': playlist_uploader,
                    'count': len(tracks),
                    'truncated': len(entries) >= MAX_TRACKS,
                    'thumbnail': tracks[0]['thumbnail'] if tracks else '',
                    'tracks': tracks,
                })
        except Exception as e:
            print(f"Playlist error: {e}")
            self.send_json_response({'error': str(e)}, status=500)

    def handle_related(self, params):
        title = params.get('title', [''])[0]
        video_id = params.get('id', [''])[0]
        uploader = params.get('uploader', [''])[0]

        # ---- Attempt 1: YouTube Mix radio playlist (uses YT's own recs) ----
        if video_id:
            results = self._try_radio_mix(video_id)
            if results:
                self.send_json_response(results)
                return

        # ---- Attempt 2: Filtered search fallback ----
        if uploader:
            search_query = f"{uploader} similar songs -cover -remix -karaoke -slowed"
        elif title:
            search_query = f"{title} mix -cover -remix -karaoke -slowed -instrumental"
        else:
            search_query = "top hindi drive songs"

        ydl_opts = {
            'quiet': True,
            'extract_flat': True,
            'default_search': 'ytsearch15',
            'no_warnings': True
        }

        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                res = ydl.extract_info(f"ytsearch15:{search_query}", download=False)
                results = []
                for entry in res.get('entries', []):
                    if not entry:
                        continue
                    v_id = entry.get('id')
                    if not v_id or v_id == video_id:
                        continue
                    entry_title = entry.get('title') or ''
                    if is_version_like(entry_title):
                        continue
                    results.append({
                        'id': v_id,
                        'title': entry_title,
                        'uploader': entry.get('uploader') or entry.get('channel') or 'YouTube',
                        'thumbnail': f"https://i.ytimg.com/vi/{v_id}/hqdefault.jpg"
                    })
                    if len(results) >= 8:
                        break

                # If filtering removed everything, fall back to unfiltered results
                if not results:
                    for entry in res.get('entries', []):
                        if entry and entry.get('id') and entry.get('id') != video_id:
                            v_id = entry['id']
                            results.append({
                                'id': v_id,
                                'title': entry.get('title'),
                                'uploader': entry.get('uploader') or entry.get('channel') or 'YouTube',
                                'thumbnail': f"https://i.ytimg.com/vi/{v_id}/hqdefault.jpg"
                            })
                            if len(results) >= 6:
                                break

                self.send_json_response(results)
        except Exception as e:
            print(f"Related error: {e}")
            self.send_json_response({'error': str(e)}, status=500)

    def _try_radio_mix(self, video_id):
        """Fetch YouTube's own radio/mix playlist for the given video."""
        ydl_opts = {
            'quiet': True,
            'extract_flat': True,
            'no_warnings': True,
            'playlistend': 12,
        }
        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                radio_url = f"https://www.youtube.com/playlist?list=RDAMVM{video_id}"
                res = ydl.extract_info(radio_url, download=False)
                entries = res.get('entries') or []

                # Need at least a few real entries; the first entry is usually
                # the seed video itself, so skip it.
                if len(entries) < 3:
                    return []

                results = []
                for entry in entries:
                    if not entry:
                        continue
                    v_id = entry.get('id')
                    if not v_id or v_id == video_id:
                        continue
                    entry_title = entry.get('title') or ''
                    if is_version_like(entry_title):
                        continue
                    results.append({
                        'id': v_id,
                        'title': entry_title,
                        'uploader': entry.get('uploader') or entry.get('channel') or 'YouTube',
                        'thumbnail': f"https://i.ytimg.com/vi/{v_id}/hqdefault.jpg"
                    })
                    if len(results) >= 8:
                        break

                return results
        except Exception as e:
            print(f"Radio mix failed for {video_id}: {e}")
            return []

    def send_json_response(self, data, status=200):
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.end_headers()
        self.wfile.write(json.dumps(data).encode('utf-8'))

    def log_message(self, format, *args):
        pass


if __name__ == '__main__':
    os.chdir(DIRECTORY)
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("", PORT), CustomHandler) as httpd:
        print(f"Backend API running at http://localhost:{PORT}")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("Server stopped.")