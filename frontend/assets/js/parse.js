// Understands anything a person might paste into the search box.
// Mirrors backend/server.py:parse_input - both are tested against backend/tests/parse_cases.json.

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;
const BARE_PLAYLIST_RE = /^(?:PL[\w-]{16,}|UU[\w-]{22}|FL[\w-]{20,}|OLAK5uy_[\w-]{30,}|RD[\w-]{11,}|EC[\w-]{10,}|UL[\w-]{10,}|TL[\w-]{10,}|PU[\w-]{10,}|RDMM|LM)$/;
const HANDLE_RE = /^@[\w.\-·]{3,60}$/u;
const YT_HOST_RE = /^(?:(?:www|m|music|gaming|tv|studio)\.)?youtube(?:-nocookie)?\.com$|^youtu\.be$|^youtube\.googleapis\.com$/i;
const RESERVED = new Set(['channel', 'c', 'user', 'playlist', 'watch', 'w', 'v', 'embed', 'e', 'live', 'watch_popup', 'clip',
  'shorts', 'movies', 'results', 'search', 'shared', 'hashtag', 'trending', 'explore', 'feed', 'feeds', 'browse', 'oembed',
  'get_video_info', 'iframe_api', 's', 'source', 'storefront', 'oops', 'index', 'account', 't', 'about', 'upload', 'signin',
  'logout', 'premium', 'gaming', 'music', 'kids', 'podcasts', 'playables', 'reporthistory', 'tv', 'yt', 'attribution_link',
  'redirect', 'pages']);
const TABS = { videos: 'videos', featured: 'videos', home: 'videos', about: 'videos', community: 'videos', shorts: 'shorts',
  streams: 'streams', live: 'streams', playlists: 'playlists', podcasts: 'playlists', releases: 'playlists' };

export function parseTimestamp(value) {
  if (value == null) return null;
  const s = String(value).trim().toLowerCase();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.floor(Number(s));
  let m = s.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})$/);
  if (m) return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  m = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (m && (m[1] || m[2] || m[3])) return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
  return null;
}

export function looksLikeVideoId(s) {
  if (!VIDEO_ID_RE.test(s)) return false;
  if (/[0-9_-]/.test(s)) return true;
  return /[a-z]/.test(s) && /[A-Z]/.test(s.slice(1));
}

const first = (params, ...names) => {
  for (const n of names) {
    const v = params.get(n);
    if (v) return v;
  }
  return null;
};

export function parseInput(input, depth = 0) {
  const text = String(input ?? '').trim();
  if (!text) return { type: 'none' };

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  const hostish = /^(?:(?:www|m|music|gaming)\.)?(?:youtube(?:-nocookie)?\.com|youtu\.be)(?:[/?#]|$)/i.test(text);
  if (!hasScheme && !hostish) {
    if (HANDLE_RE.test(text) || CHANNEL_ID_RE.test(text)) return { type: 'channel', ref: text, tab: 'videos' };
    if (BARE_PLAYLIST_RE.test(text)) return { type: 'playlist', list: text };
    if (looksLikeVideoId(text)) return { type: 'video', id: text };
    return { type: 'search', q: text };
  }

  let url;
  try {
    url = new URL(hasScheme ? text : `https://${text}`);
  } catch {
    return { type: 'search', q: text };
  }
  const host = url.hostname.toLowerCase();
  const qs = url.searchParams;
  const segs = url.pathname.split('/').filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });

  if (depth < 2) {
    if (host.endsWith('google.com') && segs[0] === 'url') {
      const inner = first(qs, 'q', 'url');
      if (inner) return parseInput(inner, depth + 1);
    }
    if (YT_HOST_RE.test(host) && segs[0] === 'redirect') {
      const inner = first(qs, 'q');
      if (inner) return parseInput(inner, depth + 1);
    }
    if (YT_HOST_RE.test(host) && segs[0] === 'attribution_link') {
      const inner = first(qs, 'u');
      if (inner) return parseInput(`https://www.youtube.com${inner}`, depth + 1);
    }
  }
  if (!YT_HOST_RE.test(host)) return { type: 'search', q: text, not_youtube: true };

  const start = parseTimestamp(first(qs, 't', 'start', 'time_continue'));
  const end = parseTimestamp(first(qs, 'end'));
  const list = first(qs, 'list');
  const idx = first(qs, 'index');
  const index = idx && /^\d+$/.test(idx) ? Number(idx) : null;
  const video = (id, extra = {}) => ({ type: 'video', id, start, end, list, index, ...extra });
  const tabOf = (i) => (segs[i] ? (TABS[segs[i]] || 'videos') : 'videos');

  if (host === 'youtu.be') return segs[0] && VIDEO_ID_RE.test(segs[0]) ? video(segs[0]) : { type: 'home' };
  if (!segs.length) return { type: 'home' };
  const head = segs[0];

  if (head === 'watch') {
    const v = qs.get('v');
    if (v && VIDEO_ID_RE.test(v)) return video(v);
    if (list) return { type: 'playlist', list, index };
    return { type: 'home' };
  }
  if (['embed', 'v', 'e', 'w'].includes(head) && segs.length > 1) {
    if (segs[1] === 'videoseries' && list) return { type: 'playlist', list, index };
    if (VIDEO_ID_RE.test(segs[1])) return video(segs[1]);
  }
  if (head === 'shorts' && segs[1] && VIDEO_ID_RE.test(segs[1])) return video(segs[1], { short: true });
  if (head === 'live' && segs[1] && VIDEO_ID_RE.test(segs[1])) return video(segs[1], { live: true });
  if (head === 'clip' && segs[1]) return { type: 'clip', id: segs[1] };
  if (head === 'playlist' && list) return { type: 'playlist', list, index };
  if (head === 'results' || head === 'search') {
    const q = first(qs, 'search_query', 'q');
    return q ? { type: 'search', q } : { type: 'home' };
  }
  if (head === 'hashtag' && segs[1]) return { type: 'search', q: `#${segs[1]}` };
  if (head === 'feed') return segs[1] === 'history' ? { type: 'history' } : { type: 'home' };
  if (head === 'channel' && segs[1]) return { type: 'channel', ref: segs[1], tab: tabOf(2) };
  if ((head === 'c' || head === 'user') && segs[1]) return { type: 'channel', ref: `${head}/${segs[1]}`, tab: tabOf(2) };
  if (head.startsWith('@') && HANDLE_RE.test(head)) return { type: 'channel', ref: head, tab: tabOf(1) };
  if (!RESERVED.has(head.toLowerCase()) && /^[\w.\-]+$/.test(head)) return { type: 'channel', ref: `c/${head}`, tab: tabOf(1) };
  if (list) return { type: 'playlist', list, index };
  const v = qs.get('v');
  if (v && VIDEO_ID_RE.test(v)) return video(v);
  return { type: 'home' };
}

// ------------------------------------------------------------ route hrefs --
const enc = encodeURIComponent;

function qsOf(obj) {
  const parts = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v == null || v === '' || v === false) continue;
    parts.push(`${k}=${enc(v === true ? '1' : v)}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

export const routes = {
  home: () => '/',
  watch: ({ id, list, index, t, short } = {}) => `/watch${qsOf({ v: id, list, index, t: t ? Math.floor(t) : null, short })}`,
  link: (p) => `/link${qsOf({ v: p.id, list: p.list, index: p.index, t: p.start, e: p.end, short: p.short, clip: p.clip })}`,
  results: (q, extra = {}) => `/results${qsOf({ q, ...extra })}`,
  playlist: (list, extra = {}) => `/playlist${qsOf({ list, ...extra })}`,
  channel: (ref, tab) => `/channel/${enc(ref)}${tab && tab !== 'videos' ? `/${tab}` : ''}`,
  history: () => '/history',
  saved: () => '/saved',
  room: (code) => `/room/${enc(code)}`,
  feed: () => '/feed',
  library: (tab = 'liked', id) => `/library/${tab}${id ? `/${enc(id)}` : ''}`,
};

/** Where should a parsed input go? Videos go to the preview ("link") page, like the original app. */
export function routeForParsed(p, { autoplay = false } = {}) {
  switch (p.type) {
    case 'video':
      return autoplay
        ? routes.watch({ id: p.id, list: p.list, index: p.index, t: p.start, short: p.short })
        : routes.link(p);
    case 'clip': return routes.link({ clip: p.id });
    case 'playlist': return routes.playlist(p.list, { index: p.index });
    case 'channel': return routes.channel(p.ref, p.tab);
    case 'history': return routes.history();
    case 'home': return routes.home();
    case 'search': return routes.results(p.q);
    default: return null;
  }
}

export const href = (path) => `#${path}`;
export const isMix = (list) => /^RD/.test(list || '');
