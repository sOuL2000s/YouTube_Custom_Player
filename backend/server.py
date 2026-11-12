import http.server
import socketserver
import urllib.parse
import urllib.request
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
        elif path == '/api/suggest':
            self.handle_suggest(query_params)
        elif path == '/api/resolve':
            self.handle_resolve(query_params)
        elif path == '/api/refine':
            self.handle_refine(query_params)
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
        page = int(params.get('page', ['1'])[0] or 1)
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

        SEARCH_COUNT = 25  # richer result set (was 10)

        ydl_opts = {
            'quiet': True,
            'extract_flat': True,
            'default_search': f'ytsearch{SEARCH_COUNT}',
            'no_warnings': True
        }

        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                # Page 1 = results 1–25, page 2 = 26–50, etc.
                # yt-dlp's search doesn't support offset natively, so we use
                # YouTube's sp parameter via a search URL for page > 1.
                if page > 1:
                    offset = (page - 1) * SEARCH_COUNT
                    # "search" URL variant that yt-dlp supports with pagination:
                    search_url = (
                        f"https://www.youtube.com/results?search_query={urllib.parse.quote(q)}"
                        f"&sp=EgIQAQ%253D%253D"  # filters to videos only
                    )
                    # Fall back to a simple larger fetch and slice
                    search_query = f"ytsearch{offset + SEARCH_COUNT}:{q}"
                else:
                    search_query = q if q.startswith(('http://', 'https://')) else f"ytsearch{SEARCH_COUNT}:{q}"

                res = ydl.extract_info(search_query, download=False)

                results = []
                entries = res.get('entries', [res]) if 'entries' in res or 'id' in res else []

                # Dedupe by id (yt-dlp sometimes returns duplicates)
                seen_ids = set()
                for entry in entries:
                    if not entry:
                        continue
                    video_id = entry.get('id')
                    if not video_id or video_id in seen_ids:
                        continue
                    seen_ids.add(video_id)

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

                # Slice for pagination: only return this page's slice
                start = (page - 1) * SEARCH_COUNT
                self.send_json_response(results[start:start + SEARCH_COUNT])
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
        """Return RANKED, relevant recommendations.

        Strategy (in priority order):
          1. YouTube's own RDAMVM radio mix — already relevance-ordered by YT.
             We return it IN ORDER (frontend plays the first), not randomly.
          2. If radio fails, use YT search scoped to the same uploader.
          3. Last resort: YT search on the song title.
        Results are de-duplicated and filtered against version spam.
        """
        title = params.get('title', [''])[0]
        video_id = params.get('id', [''])[0]
        uploader = params.get('uploader', [''])[0]

        seen = set()
        if video_id:
            seen.add(video_id)

        # ---- Attempt 1: YouTube's own radio mix (best relevance) ----
        if video_id:
            results = self._try_radio_mix(video_id)
            if results:
                # Filter out already-seen + version spam, keep YT's ordering
                clean = []
                for r in results:
                    if r['id'] in seen:
                        continue
                    if is_version_like(r['title']):
                        continue
                    clean.append(r)
                    seen.add(r['id'])
                if clean:
                    self.send_json_response(clean[:10])
                    return

        # ---- Attempt 2 & 3: relevance-scored search fallback ----
        # Build a couple of query variants, merge + score them.
        queries = []
        if uploader and title:
            queries.append(f'"{uploader}" songs')
            queries.append(f'{title} {uploader}')
        if uploader:
            queries.append(f'{uploader} similar songs')
        if title:
            queries.append(f'{title} song')

        if not queries:
            queries.append("top hindi drive songs")

        scored = []
        try:
            ydl_opts = {
                'quiet': True,
                'extract_flat': True,
                'default_search': 'ytsearch15',
                'no_warnings': True,
            }
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                for q in queries[:2]:  # cap to 2 searches to keep latency low
                    try:
                        res = ydl.extract_info(f"ytsearch15:{q}", download=False)
                    except Exception:
                        continue
                    entries = res.get('entries') or []
                    for rank, entry in enumerate(entries):
                        if not entry:
                            continue
                        v_id = entry.get('id')
                        if not v_id or v_id in seen:
                            continue
                        e_title = entry.get('title') or ''
                        if is_version_like(e_title):
                            continue
                        e_up = entry.get('uploader') or entry.get('channel') or ''

                        # Relevance score
                        score = 0.0
                        # Same uploader strongly preferred
                        if uploader and e_up and uploader.lower() in e_up.lower():
                            score += 5.0
                        # Title token overlap
                        if title:
                            t_tokens = set(re.findall(r'\w+', title.lower()))
                            e_tokens = set(re.findall(r'\w+', e_title.lower()))
                            if t_tokens:
                                score += 3.0 * (len(t_tokens & e_tokens) / len(t_tokens))
                        # Higher YT rank = better
                        score += max(0.0, 2.0 - rank * 0.1)

                        scored.append((score, {
                            'id': v_id,
                            'title': e_title,
                            'uploader': e_up or 'YouTube',
                            'thumbnail': f"https://i.ytimg.com/vi/{v_id}/hqdefault.jpg",
                        }))
                        seen.add(v_id)

            if scored:
                scored.sort(key=lambda x: x[0], reverse=True)
                results = [item for _, item in scored[:10]]
                self.send_json_response(results)
                return

            # Absolute last resort: unfiltered radio entries
            self.send_json_response([])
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
                    if len(results) >= 12:  # grab more so caller can rank/dedupe
                        break

                # NOTE: keep YouTube's ordering — do NOT shuffle. YT's RDAMVM
                # playlist is already relevance-ranked.
                return results
        except Exception as e:
            print(f"Radio mix failed for {video_id}: {e}")
            return []

    def handle_suggest(self, params):
        """Proxy YouTube's public autocomplete endpoint — gives real YT suggestions."""
        q = params.get('q', [''])[0].strip()
        if not q:
            self.send_json_response([])
            return
        try:
            url = (
                "https://suggestqueries.google.com/complete/search"
                f"?client=firefox&ds=yt&q={urllib.parse.quote(q)}"
            )
            req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
            with urllib.request.urlopen(req, timeout=5) as resp:
                raw = resp.read().decode('utf-8', errors='ignore')
            data = json.loads(raw)
            # Google returns [query, [suggestions...], ...]
            suggestions = data[1] if len(data) > 1 and isinstance(data[1], list) else []
            self.send_json_response(suggestions[:12])
        except Exception as e:
            print(f"Suggest error: {e}")
            self.send_json_response([])

    def handle_resolve(self, params):
        """Resolve a pasted URL (video OR playlist) into metadata WITHOUT playing."""
        url = params.get('url', [''])[0].strip()
        if not url:
            self.send_json_response({'error': 'No URL'}, status=400)
            return

        if extract_playlist_id(url) and 'watch?' not in url:
            # Pure playlist URL -> return playlist metadata
            self.handle_playlist({'url': [url]})
            return

        # Video URL (may also carry list=, but user pasted a video — resolve the video)
        video_id = extract_video_id(url)
        if video_id:
            ydl_opts = {'quiet': True, 'extract_flat': True, 'no_warnings': True}
            try:
                with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                    info = ydl.extract_info(
                        f"https://www.youtube.com/watch?v={video_id}", download=False
                    )
                    self.send_json_response({
                        'type': 'video',
                        'id': video_id,
                        'title': info.get('title') or 'YouTube Video',
                        'uploader': info.get('uploader') or info.get('channel') or 'YouTube',
                        'duration': info.get('duration'),
                        'thumbnail': f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
                        'has_playlist': bool(extract_playlist_id(url)),
                        'playlist_id': extract_playlist_id(url),
                    })
                    return
            except Exception as e:
                print(f"Resolve video error: {e}")
                self.send_json_response({
                    'type': 'video',
                    'id': video_id,
                    'title': 'YouTube Video',
                    'uploader': 'YouTube',
                    'duration': None,
                    'thumbnail': f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
                    'has_playlist': bool(extract_playlist_id(url)),
                    'playlist_id': extract_playlist_id(url),
                })
                return

        self.send_json_response({'error': 'Unrecognized URL'}, status=400)

    def handle_refine(self, params):
        """Return 'people also search for' style refinement chips.

        Uses YouTube's autocomplete with a trailing space + common suffixes
        to surface likely next-queries. Much cheaper than a real search.
        """
        q = params.get('q', [''])[0].strip()
        if not q:
            self.send_json_response([])
            return

        suffixes = [' songs', ' remix', ' live', ' playlist', ' 2024', ' hits', ' mashup']
        suggestions = set()

        try:
            for suffix in suffixes[:4]:  # cap to keep it fast
                url = (
                    "https://suggestqueries.google.com/complete/search"
                    f"?client=firefox&ds=yt&q={urllib.parse.quote(q + suffix)}"
                )
                req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
                with urllib.request.urlopen(req, timeout=3) as resp:
                    raw = resp.read().decode('utf-8', errors='ignore')
                data = json.loads(raw)
                if len(data) > 1 and isinstance(data[1], list):
                    for s in data[1]:
                        if s.lower() != q.lower() and len(s) < 60:
                            suggestions.add(s)
                if len(suggestions) >= 8:
                    break
            self.send_json_response(list(suggestions)[:8])
        except Exception as e:
            print(f"Refine error: {e}")
            self.send_json_response([])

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