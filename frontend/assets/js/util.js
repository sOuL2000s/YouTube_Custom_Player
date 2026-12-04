// Small shared helpers: DOM builder, formatting, storage, icons, emitter.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/** Tiny hyperscript: h('div', {class:'x', onClick: fn}, child, [children]) */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.length > 2 && k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
  }
  append(el, children);
  return el;
}

export function append(el, children) {
  for (const c of [children].flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

export function emitter() {
  const map = new Map();
  return {
    on(ev, fn) {
      if (!map.has(ev)) map.set(ev, new Set());
      map.get(ev).add(fn);
      return () => map.get(ev)?.delete(fn);
    },
    emit(ev, ...args) {
      // iterate a snapshot: a listener that (re)subscribes while handling the event must not be called again by this emit
      [...(map.get(ev) || [])].forEach((fn) => {
        try { fn(...args); } catch (e) { console.error(`[${ev}]`, e); }
      });
    },
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

export function debounce(fn, ms) {
  let t;
  const wrapped = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  wrapped.cancel = () => clearTimeout(t);
  return wrapped;
}

let uidCounter = 0;
export const uid = () => `${Date.now().toString(36)}${(uidCounter++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;

// ---------------------------------------------------------------- storage --
const memory = new Map();
export const store = {
  get(key, fallback = null) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch {
      return memory.has(key) ? memory.get(key) : fallback;
    }
  },
  set(key, value) {
    memory.set(key, value);
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode / quota */ }
  },
  del(key) {
    memory.delete(key);
    try { localStorage.removeItem(key); } catch { /* ignore */ }
  },
};

// ------------------------------------------------------------- formatting --
export function fmtDuration(sec) {
  if (sec == null || !isFinite(sec) || sec < 0) return '';
  sec = Math.floor(sec);
  const hh = Math.floor(sec / 3600);
  const mm = Math.floor((sec % 3600) / 60);
  const ss = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hh > 0 ? `${hh}:${pad(mm)}:${pad(ss)}` : `${mm}:${pad(ss)}`;
}

export function fmtCount(n) {
  if (n == null || isNaN(n)) return '';
  n = Number(n);
  if (n < 1000) return String(n);
  const units = [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
  for (let i = 0; i < units.length; i++) {
    const [v, u] = units[i];
    if (n >= v) {
      let x = n / v;
      x = x >= 100 ? Math.round(x) : Math.round(x * 10) / 10;
      if (x >= 1000 && i > 0) return `1${units[i - 1][1]}`;   // 999,999 -> 1M
      return `${String(x).replace(/\.0$/, '')}${u}`;
    }
  }
  return String(n);
}

export const fmtViews = (n) => (n == null ? '' : `${fmtCount(n)} view${n === 1 ? '' : 's'}`);

const rtf = (typeof Intl !== 'undefined' && Intl.RelativeTimeFormat)
  ? new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }) : null;

export function timeAgo(ts) {
  if (!ts) return '';
  const diff = Math.floor(Date.now() / 1000 - ts);
  const steps = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [unit, secs] of steps) {
    if (diff >= secs) {
      const n = Math.floor(diff / secs);
      return rtf ? rtf.format(-n, unit) : `${n} ${unit}${n > 1 ? 's' : ''} ago`;
    }
  }
  return 'just now';
}

export function fmtDate(ts) {
  if (!ts) return '';
  try {
    return new Date(ts * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  } catch { return ''; }
}

export const initialOf = (name) => (String(name || '?').trim()[0] || '?').toUpperCase();

export function hueOf(name) {
  let hash = 0;
  for (const ch of String(name || '')) hash = (hash * 31 + ch.codePointAt(0)) % 360;
  return hash;
}

export const thumbFor = (id, q = 'mqdefault') => `https://i.ytimg.com/vi/${id}/${q}.jpg`;
export const watchUrl = (id, t) => `https://www.youtube.com/watch?v=${id}${t ? `&t=${Math.floor(t)}s` : ''}`;

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h('textarea', { style: { position: 'fixed', opacity: '0' } });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
    return ok;
  }
}

// ------------------------------------------------- description rich text --
const TOKEN = /(https?:\/\/[^\s<>"']+)|((?:\d{1,2}:)?\d{1,2}:\d{2})|(#[\p{L}\p{N}_]{2,})/gu;

export function parseClock(text) {
  const parts = String(text).split(':').map(Number);
  if (parts.some(isNaN)) return null;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

/**
 * Turn a plain-text description into DOM: links, clickable timestamps, hashtags.
 * `onLink(url)` may return a '#/route' for URLs that point at YouTube content.
 */
export function richText(text, { onLink } = {}) {
  const frag = document.createDocumentFragment();
  const lines = String(text || '').split('\n');
  lines.forEach((line, li) => {
    let last = 0;
    TOKEN.lastIndex = 0;
    let m;
    while ((m = TOKEN.exec(line))) {
      const before = line[m.index - 1];
      if (m[2] && before && /[\w:]/.test(before)) continue;       // part of a longer token
      if (m.index > last) frag.append(line.slice(last, m.index));
      if (m[1]) {
        let url = m[1];
        const trail = url.match(/[.,;:!?)\]]+$/);
        if (trail) url = url.slice(0, -trail[0].length);
        const route = onLink ? onLink(url) : null;
        const a = h('a', route ? { href: route } : { href: url, target: '_blank', rel: 'noopener noreferrer nofollow' }, url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 60));
        frag.append(a);
        last = m.index + url.length;
        TOKEN.lastIndex = last;
        continue;
      } else if (m[2]) {
        const secs = parseClock(m[2]);
        frag.append(h('a', { href: '#', class: 'ts', dataset: { t: secs } }, m[2]));
      } else if (m[3]) {
        frag.append(h('a', { href: `#/results?q=${encodeURIComponent(m[3])}` }, m[3]));
      }
      last = m.index + m[0].length;
    }
    if (last < line.length) frag.append(line.slice(last));
    if (li < lines.length - 1) frag.append(document.createElement('br'));
  });
  return frag;
}

/** Fallback chapter detection from a description ("0:00 Intro" lines). */
export function chaptersFromDescription(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*(?:[-•*]\s*)?((?:\d{1,2}:)?\d{1,2}:\d{2})\s*[-–—:|]?\s*(.+?)\s*$/);
    if (m) out.push({ start: parseClock(m[1]), title: m[2] });
  }
  if (out.length >= 3 && out[0].start === 0 && out.every((c, i) => i === 0 || c.start > out[i - 1].start)) {
    return out.map((c, i) => ({ ...c, end: out[i + 1]?.start ?? null }));
  }
  return [];
}

// ------------------------------------------------------------------ icons --
const S = 'stroke';      // stroke-style icon (feather-like)
const F = 'fill';        // filled icon
const ICONS = {
  play: [F, '<path d="M8 5v14l11-7z"/>'],
  pause: [F, '<path d="M6 5h4v14H6zM14 5h4v14h-4z"/>'],
  next: [F, '<path d="M6 6l9 6-9 6V6zM17 6h2v12h-2z"/>'],
  prev: [F, '<path d="M18 6l-9 6 9 6V6zM5 6h2v12H5z"/>'],
  search: [S, '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/>'],
  x: [S, '<path d="M18 6L6 18M6 6l12 12"/>'],
  menu: [S, '<path d="M3 6h18M3 12h18M3 18h18"/>'],
  home: [S, '<path d="M3 11l9-8 9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>'],
  history: [S, '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>'],
  clock: [S, '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'],
  bookmark: [S, '<path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z"/>'],
  bookmarkFill: [F, '<path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z"/>'],
  queue: [S, '<path d="M8 6h13M8 12h13M8 18h13"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>'],
  queueAdd: [S, '<path d="M3 6h13M3 12h13M3 18h7M18 14v6M15 17h6"/>'],
  playNext: [S, '<path d="M3 6h13M3 12h8M3 18h8"/><path d="M15 13l6 4-6 4z" fill="currentColor"/>'],
  more: [F, '<circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/>'],
  shuffle: [S, '<path d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/>'],
  repeat: [S, '<path d="M17 2l4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/>'],
  repeatOne: [S, '<path d="M17 2l4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/><path d="M11 10h1.5v4"/>'],
  volume: [S, '<path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>'],
  volumeLow: [S, '<path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/>'],
  mute: [S, '<path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M22 9l-6 6M16 9l6 6"/>'],
  gauge: [S, '<path d="M12 14l4-4"/><path d="M3.3 17a10 10 0 1 1 17.4 0"/>'],
  sun: [S, '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'],
  moon: [S, '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'],
  external: [S, '<path d="M14 3h7v7M10 14L21 3M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"/>'],
  link: [S, '<path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/>'],
  share: [S, '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/>'],
  trash: [S, '<path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1L5 6M10 11v6M14 11v6"/>'],
  grip: [F, '<circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/>'],
  chevronDown: [S, '<path d="M6 9l6 6 6-6"/>'],
  chevronUp: [S, '<path d="M6 15l6-6 6 6"/>'],
  chevronRight: [S, '<path d="M9 6l6 6-6 6"/>'],
  chevronLeft: [S, '<path d="M15 6l-6 6 6 6"/>'],
  theater: [S, '<rect x="2" y="6" width="20" height="12" rx="2"/>'],
  mini: [S, '<rect x="3" y="4" width="18" height="16" rx="2"/><rect x="12" y="12" width="7" height="5" rx="1" fill="currentColor"/>'],
  expand: [S, '<path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3"/>'],
  user: [S, '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>'],
  check: [S, '<path d="M5 13l4 4L19 7"/>'],
  alert: [S, '<path d="M12 3l10 18H2L12 3z"/><path d="M12 10v5M12 18v.01"/>'],
  info: [S, '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>'],
  keyboard: [S, '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>'],
  live: [S, '<circle cx="12" cy="12" r="2"/><path d="M16.2 7.8a6 6 0 0 1 0 8.4M7.8 16.2a6 6 0 0 1 0-8.4M19 5a10 10 0 0 1 0 14M5 19a10 10 0 0 1 0-14"/>'],
  shorts: [S, '<path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z"/>'],
  playlist: [S, '<path d="M3 6h12M3 12h12M3 18h8"/><path d="M19 9v7"/><circle cx="17" cy="16" r="2"/>'],
  music: [S, '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>'],
  refresh: [S, '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>'],
  comment: [S, '<path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>'],
  sort: [S, '<path d="M3 6h18M6 12h12M10 18h4"/>'],
  filter: [S, '<path d="M3 5h18l-7 8v6l-4 2v-8L3 5z"/>'],
  film: [S, '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M7 3v18M17 3v18M3 8h4M3 12h18M3 16h4M17 8h4M17 16h4"/>'],
  plus: [S, '<path d="M12 5v14M5 12h14"/>'],
  arrowUp: [S, '<path d="M12 19V5M5 12l7-7 7 7"/>'],
  arrowDown: [S, '<path d="M12 5v14M5 12l7 7 7-7"/>'],
  users: [S, '<circle cx="9" cy="8" r="3.5"/><path d="M2 21a7 7 0 0 1 14 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5a7 7 0 0 1 4 6.5"/>'],
  copy: [S, '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>'],
  send: [F, '<path d="M3 20.5v-6.7l9-1.8-9-1.8V3.5L22 12 3 20.5z"/>'],
  crown: [F, '<path d="M3 7l4.5 4L12 4l4.5 7L21 7l-2 11H5L3 7zM5 20h14v2H5z"/>'],
  lock: [S, '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'],
  unlock: [S, '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/>'],
  mic: [S, '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4M8 22h8"/>'],
  micOff: [S, '<path d="M2 2l20 20"/><path d="M9 9v2a3 3 0 0 0 5.1 2.1M15 9.3V5a3 3 0 0 0-5.9-.8"/><path d="M5 11a7 7 0 0 0 11.5 5.3M19 11a7 7 0 0 1-.6 2.8M12 18v4M8 22h8"/>'],
  video: [S, '<rect x="2" y="6" width="14" height="12" rx="2"/><path d="M16 10l6-3v10l-6-3z"/>'],
  videoOff: [S, '<path d="M2 2l20 20"/><path d="M16 11.5V8a2 2 0 0 0-2-2H8M5 6a2 2 0 0 0-3 1.7V16a2 2 0 0 0 2 2h10a2 2 0 0 0 1.4-.6"/><path d="M16 10l6-3v10l-3.5-1.8"/>'],
  monitor: [S, '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>'],
  monitorOff: [S, '<path d="M2 2l20 20"/><path d="M8 3h12a2 2 0 0 1 2 2v10M2 8v9a2 2 0 0 0 2 2h9M8 21h8M12 17v4"/>'],
  pencil: [S, '<path d="M17 3l4 4L8 20l-5 1 1-5L17 3z"/><path d="M14 6l4 4"/>'],
  smile: [S, '<circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2.5 4 2.5S16 14 16 14M9 9.5h.01M15 9.5h.01"/>'],
  settings: [S, '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'],
  marker: [S, '<path d="M9 11l4 4M3 21l4-1 11-11-3-3L4 17l-1 4z"/><path d="M14 6l3 3"/>'],
  eraser: [S, '<path d="M20 20H9L3.5 14.5a2 2 0 0 1 0-2.8L12 3.2a2 2 0 0 1 2.8 0l5.5 5.5a2 2 0 0 1 0 2.8L12 20"/><path d="M7 11l6 6"/>'],
  lineTool: [S, '<path d="M5 19L19 5"/>'],
  arrowTool: [S, '<path d="M5 19L19 5M9 5h10v10"/>'],
  rectTool: [S, '<rect x="4" y="6" width="16" height="12" rx="1"/>'],
  ellipseTool: [S, '<ellipse cx="12" cy="12" rx="9" ry="6"/>'],
  textTool: [S, '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>'],
  undo: [S, '<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>'],
  redo: [S, '<path d="M15 14l5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h3"/>'],
  download: [S, '<path d="M12 3v12M7 10l5 5 5-5M4 21h16"/>'],
  logout: [S, '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>'],
};

export function icon(name, size = 24) {
  const def = ICONS[name];
  const holder = document.createElement('span');
  const body = def ? def[1] : '';
  const attrs = !def || def[0] === F
    ? 'fill="currentColor"'
    : 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
  holder.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" ${attrs} aria-hidden="true" focusable="false">${body}</svg>`;
  const svg = holder.firstElementChild;
  svg.classList.add('ic');
  return svg;
}

/** Swap the icon inside a button without recreating the button. */
export function setIcon(btn, name, size = 24) {
  const old = btn.querySelector('svg.ic');
  const fresh = icon(name, size);
  if (old) old.replaceWith(fresh); else btn.prepend(fresh);
}
