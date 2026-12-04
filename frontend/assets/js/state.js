// Application state + persistence (queue, playlist context, history, saved, settings).
import { emitter, store, uid, thumbFor } from './util.js';

export const bus = emitter();
export const on = bus.on;
export const emit = bus.emit;

const DEFAULT_SETTINGS = {
  autoplay: true, shuffle: false, loop: 'off', volume: 100, muted: false, rate: 1,
  theme: 'dark', sidebar: true, theater: false, miniHidden: false,
};

export const S = {
  settings: { ...DEFAULT_SETTINGS, ...(store.get('ytp.settings', {}) || {}) },
  current: null,          // the video loaded in the player
  ctx: null,              // playlist / mix being played through: {id,title,items[],index,hasMore,nextStart,isMix,native}
  queue: [],              // manual "up next" queue
  history: [],            // newest first
  saved: [],              // watch later
  recent: [],             // recent searches
  related: { for: null, items: [] },
  back: [],               // session "previous track" stack
  ui: { state: -1, time: 0, dur: 0, seeking: false, route: 'home', playerReady: false },
};

// ------------------------------------------------------------- item shape --
export function normItem(x) {
  if (!x) return null;
  const id = x.id || x.video_id;
  if (!id) return null;
  return {
    kind: x.kind || 'video',
    id,
    title: x.title || '',
    channel: x.channel ?? x.uploader ?? x.author ?? '',
    channel_id: x.channel_id || null,
    channel_handle: x.channel_handle || null,
    duration: x.duration ?? null,
    thumbnail: x.thumbnail || thumbFor(id),
    view_count: x.view_count ?? null,
    timestamp: x.timestamp ?? null,
    live_status: x.live_status || null,
    is_short: !!x.is_short,
    description: x.description || null,
    video_count: x.video_count ?? null,
    handle: x.handle || null,
    subscribers: x.subscribers ?? null,
    verified: !!x.verified,
    viewers: x.viewers ?? null,
  };
}

const slim = (it) => ({
  id: it.id, title: it.title, channel: it.channel, channel_id: it.channel_id, channel_handle: it.channel_handle,
  duration: it.duration, thumbnail: it.thumbnail, live_status: it.live_status, is_short: it.is_short,
  view_count: it.view_count, timestamp: it.timestamp,
});

// ------------------------------------------------------------ persistence --
let saveTimers = {};
function persistSoon(key, getter) {
  clearTimeout(saveTimers[key]);
  saveTimers[key] = setTimeout(() => store.set(key, getter()), 200);
}

export function saveSettings(patch = {}) {
  Object.assign(S.settings, patch);
  store.set('ytp.settings', S.settings);
  emit('settings', patch);
}

const persistQueue = () => persistSoon('ytp.queue', () => S.queue.map((q) => ({ ...slim(q), qid: q.qid })));
const persistHistory = () => persistSoon('ytp.history', () => S.history.map((h) => ({ ...slim(h), at: h.at })));
const persistSaved = () => persistSoon('ytp.saved', () => S.saved.map(slim));
const persistRecent = () => persistSoon('ytp.recent', () => S.recent);
export function persistCtx() {
  persistSoon('ytp.ctx', () => (S.ctx && !S.ctx.native
    ? { ...S.ctx, items: S.ctx.items.slice(0, 400).map(slim) } : null));
}
export function persistCurrent(pos = null) {
  if (!S.current) { store.del('ytp.current'); return; }
  store.set('ytp.current', { item: slim(S.current), pos: pos ?? 0, start: S.current.start ?? null });
}

export function loadPersisted() {
  const q = store.get('ytp.queue') ?? store.get('yt_queue', []);          // yt_queue = pre-rewrite key
  S.queue = (Array.isArray(q) ? q : []).map((x) => (x && normItem(x) ? { ...normItem(x), qid: x.qid || uid() } : null)).filter(Boolean);
  const hist = store.get('ytp.history', []);
  S.history = (Array.isArray(hist) ? hist : []).map((x) => (normItem(x) ? { ...normItem(x), at: x.at || Date.now() } : null)).filter(Boolean);
  const saved = store.get('ytp.saved', []);
  S.saved = (Array.isArray(saved) ? saved : []).map(normItem).filter(Boolean);
  const recent = store.get('ytp.recent') ?? store.get('yt_recent_searches', []);
  S.recent = (Array.isArray(recent) ? recent : []).filter((s) => typeof s === 'string').slice(0, 10);
  const ctx = store.get('ytp.ctx', null);
  if (ctx && Array.isArray(ctx.items) && ctx.items.length) {
    S.ctx = { ...ctx, items: ctx.items.map(normItem).filter(Boolean) };
  }
  const cur = store.get('ytp.current') ?? (store.get('yt_current_video') ? { item: store.get('yt_current_video'), pos: 0 } : null);
  if (cur?.item && normItem(cur.item)) {
    S.current = { ...normItem(cur.item), start: cur.pos || 0, restored: true };
  }
  const legacyRate = parseFloat(store.get('yt_rate', 1));
  if (!store.get('ytp.settings') && legacyRate && legacyRate !== 1) S.settings.rate = legacyRate;
}

// ----------------------------------------------------------------- queue --
// The queue normally lives in this browser. Inside a Watch Together room it is the room's shared queue:
// room.js installs a hook, mutations are sent to the server (and applied optimistically), and the server's
// copy comes back through queue.setMirror(). The personal queue in localStorage is left untouched meanwhile.
let queueHook = null;
export const setQueueHook = (hook) => { queueHook = hook; };

export const queue = {
  add(items, { next = false } = {}) {
    const list = [items].flat().map(normItem).filter(Boolean).map((i) => ({ ...i, qid: uid() }));
    if (!list.length) return 0;
    if (queueHook) { queueHook.add(list, next); return list.length; }
    if (next) S.queue.unshift(...list); else S.queue.push(...list);
    persistQueue();
    emit('queue');
    return list.length;
  },
  removeAt(i, { taken = false } = {}) {
    if (i < 0 || i >= S.queue.length) return null;
    const [gone] = S.queue.splice(i, 1);
    if (queueHook) queueHook[taken ? 'take' : 'remove'](gone.qid);
    else persistQueue();
    emit('queue');
    return gone;
  },
  /** Remove and return item i (used when it starts playing). */
  takeAt(i) { return queue.removeAt(i, { taken: true }); },
  move(from, to) {
    if (from === to || from < 0 || from >= S.queue.length) return;
    to = Math.max(0, Math.min(S.queue.length - 1, to));
    const [it] = S.queue.splice(from, 1);
    S.queue.splice(to, 0, it);
    if (queueHook) queueHook.move(it.qid, to);
    else persistQueue();
    emit('queue');
  },
  clear() {
    const old = S.queue;
    S.queue = [];
    if (queueHook) queueHook.clear();
    else persistQueue();
    emit('queue');
    return old;
  },
  restore(items) { S.queue = items; if (!queueHook) persistQueue(); emit('queue'); },
  shuffle() {
    if (queueHook) return;                                   // the shared order is not ours to shuffle
    for (let i = S.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [S.queue[i], S.queue[j]] = [S.queue[j], S.queue[i]];
    }
    persistQueue();
    emit('queue');
  },
  /** The room's queue as the server has it (never written to localStorage). */
  setMirror(items) {
    S.queue = (Array.isArray(items) ? items : []).map((x) => (normItem(x) ? { ...normItem(x), qid: x.qid || uid(), by: x.by || '', by_mid: x.by_mid || null } : null)).filter(Boolean);
    emit('queue');
  },
  /** Back from a room: bring the personal queue back. */
  reloadPersonal() {
    const q = store.get('ytp.queue', []);
    S.queue = (Array.isArray(q) ? q : []).map((x) => (x && normItem(x) ? { ...normItem(x), qid: x.qid || uid() } : null)).filter(Boolean);
    emit('queue');
  },
};

// ------------------------------------------------------- history / saved --
export function addHistory(item) {
  const it = normItem(item);
  if (!it) return;
  S.history = [{ ...it, at: Date.now() }, ...S.history.filter((h) => h.id !== it.id)].slice(0, 200);
  persistHistory();
  emit('history');
}

export function updateHistoryMeta(id, patch) {
  const h = S.history.find((x) => x.id === id);
  if (h) { Object.assign(h, patch); persistHistory(); }
  const s = S.saved.find((x) => x.id === id);
  if (s) { Object.assign(s, patch); persistSaved(); }
}

export function removeHistory(id) {
  S.history = S.history.filter((h) => h.id !== id);
  persistHistory();
  emit('history');
}

export function clearHistory() {
  S.history = [];
  persistHistory();
  emit('history');
}

export const isSaved = (id) => S.saved.some((s) => s.id === id);

export function toggleSaved(item) {
  const it = normItem(item);
  if (!it) return false;
  if (isSaved(it.id)) {
    S.saved = S.saved.filter((s) => s.id !== it.id);
    persistSaved();
    emit('saved');
    return false;
  }
  S.saved = [it, ...S.saved];
  persistSaved();
  emit('saved');
  return true;
}

export function clearSaved() { S.saved = []; persistSaved(); emit('saved'); }

// --------------------------------------------------------- recent searches --
export function pushRecent(q) {
  q = String(q || '').trim();
  if (q.length < 2) return;
  S.recent = [q, ...S.recent.filter((s) => s.toLowerCase() !== q.toLowerCase())].slice(0, 10);
  persistRecent();
}
export function removeRecent(q) { S.recent = S.recent.filter((s) => s !== q); persistRecent(); }
export function clearRecent() { S.recent = []; persistRecent(); }
