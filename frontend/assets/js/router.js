// Hash router:  #/watch?v=ID  #/results?q=...  #/playlist?list=...  #/channel/@handle/shorts
import { emitter } from './util.js';
import { parseInput, routeForParsed } from './parse.js';

const bus = emitter();
export const onRoute = (fn) => bus.on('route', fn);

let current = { name: 'home', params: {}, path: '/', segs: [] };

export function parseHash(hash = location.hash) {
  let raw = String(hash || '').replace(/^#/, '');
  if (!raw.startsWith('/')) raw = `/${raw}`;
  const [pathname, query = ''] = raw.split('?');
  const segs = pathname.split('/').filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  const params = Object.fromEntries(new URLSearchParams(query));
  const known = ['results', 'watch', 'link', 'playlist', 'channel', 'history', 'saved', 'room', 'feed', 'library'];
  const name = segs.length === 0 ? 'home' : known.includes(segs[0]) ? segs[0] : 'home';
  return { name, params, segs, path: raw };
}

export const route = () => current;

export function navigate(path, { replace = false } = {}) {
  path = String(path).replace(/^#/, '');          // accept both '/x' and '#/x'
  const target = `#${path.startsWith('/') ? path : `/${path}`}`;
  if (replace) {
    history.replaceState(null, '', target);
    dispatch();
  } else if (location.hash === target) {
    dispatch();                                    // same URL: re-render (e.g. repeated search)
  } else {
    location.hash = target;                        // hashchange will dispatch
  }
}

/** Change the URL in place without re-rendering (used while tracks auto-advance). */
export function silentReplace(path) {
  history.replaceState(null, '', `#${path}`);
  current = parseHash();
}

function dispatch() {
  const prev = current;
  current = parseHash();
  bus.emit('route', current, prev);
}

/**
 * Support youtube-style deep links: /watch?v=ID, /@handle, /playlist?list=..., ?v=ID ...
 * (works when the server falls back to index.html, as server.py and render.yaml do).
 */
export function importLocationPath() {
  const { pathname, search, hash } = location;
  if (hash && hash.length > 2) return;
  const trivial = pathname === '/' || /\/index\.html$/.test(pathname);
  if (trivial && !search) return;
  const full = `https://www.youtube.com${trivial ? '/' : pathname}${search}`;
  const qp = new URLSearchParams(search);
  let parsed = parseInput(full);
  if (trivial && parsed.type === 'home') {
    // ?v=ID / ?q=search / ?list=PL.. on the site root
    if (qp.get('v')) parsed = parseInput(`https://www.youtube.com/watch${search}`);
    else if (qp.get('list')) parsed = parseInput(`https://www.youtube.com/playlist${search}`);
    else if (qp.get('q') || qp.get('search_query')) parsed = { type: 'search', q: qp.get('q') || qp.get('search_query') };
  }
  const target = routeForParsed(parsed, { autoplay: true }) || '/';
  const clean = trivial ? pathname : '/';
  history.replaceState(null, '', `${clean}#${target}`);
}

export function startRouter() {
  window.addEventListener('hashchange', dispatch);
  dispatch();
}
