// The playback engine: wraps the YouTube IFrame player and owns "what plays next".
import { $, h, icon, clear, clamp, watchUrl, thumbFor, uid } from './util.js';
import { S, emit, on, queue, addHistory, saveSettings, normItem, persistCurrent, persistCtx, updateHistoryMeta } from './state.js';
import { api, getMeta } from './api.js';
import { toast } from './toast.js';
import { navigate } from './router.js';
import { href, routes } from './parse.js';

const ENDED = 0, PLAYING = 1, PAUSED = 2, BUFFERING = 3, CUED = 5;

let yt = null;
let ready = false;
let pendingLoad = null;
let els = {};
let stallTimer = null;
let skipTimer = null;
let relatedTimer = null;
let lastPosSave = 0;
let rateAppliedFor = null;
const unplayable = new Set();          // ids that errored this session, skipped by auto-advance

export const isReady = () => ready;
export const getYT = () => yt;

/**
 * Watch Together plugs in here (see room.js) so that this file stays free of networking code.
 * Every hook is optional; with no room active nothing below changes behaviour.
 */
export const hooks = { active: () => false, load: null, ended: null };

// ------------------------------------------------------------- bootstrap --
function loadYouTubeApi() {
  return new Promise((resolve, reject) => {
    if (window.YT && window.YT.Player) return resolve();
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => { if (previous) previous(); resolve(); };
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.async = true;
    s.onerror = () => reject(new Error('blocked'));
    document.head.append(s);
    setTimeout(() => { if (!(window.YT && window.YT.Player)) reject(new Error('timeout')); }, 15000);
  });
}

export function initPlayer() {
  els = { shell: $('#playerShell'), host: $('#ytHost'), overlay: $('#playerOverlay') };
  loadYouTubeApi().then(createPlayer).catch(() => {
    showOverlay({
      icon: 'alert', title: "The YouTube player couldn't load",
      text: 'Check your connection, or whether an ad-blocker / firewall is blocking youtube.com. Search and browsing still work.',
      actions: [{ label: 'Reload page', primary: true, onClick: () => location.reload() }],
    });
  });
  setInterval(tick, 250);
  bindMediaSession();
  on('settings', applyNativeFlags);
  keepShortcutsAlive();
}

/**
 * Clicking the video moves keyboard focus into YouTube's cross-origin iframe, and from then on none of our
 * shortcuts (i, k, j, l, f, m ...) would reach this page. Hand the focus back shortly after the click; the
 * click itself has already been delivered to the player by then.
 */
function keepShortcutsAlive() {
  window.addEventListener('blur', () => {
    setTimeout(() => {
      const a = document.activeElement;
      if (a && a.tagName === 'IFRAME' && els.shell?.contains(a)) { a.blur(); window.focus(); }
    }, 250);
  });
}

function createPlayer() {
  const playerVars = {
    playsinline: 1, rel: 0, modestbranding: 1, enablejsapi: 1, iv_load_policy: 3, fs: 1,
    hl: (navigator.language || 'en').split('-')[0],
  };
  if (location.protocol.startsWith('http')) playerVars.origin = location.origin;   // required for reliable embeds
  yt = new window.YT.Player('ytHost', {
    width: '100%', height: '100%', playerVars,
    events: { onReady, onStateChange, onError, onPlaybackRateChange: (e) => { saveSettings({ rate: e.data }); emit('player:rate', e.data); } },
  });
}

function onReady() {
  ready = true;
  S.ui.playerReady = true;
  try {
    yt.setVolume(S.settings.volume);
    if (S.settings.muted) yt.mute();
  } catch { /* ignore */ }
  if (pendingLoad) {
    const p = pendingLoad;
    pendingLoad = null;
    p();
  } else if (S.current?.restored) {
    try { yt.cueVideoById({ videoId: S.current.id, startSeconds: S.current.start || 0 }); } catch { /* ignore */ }
  }
  emit('player:ready');
}

// ------------------------------------------------------------ player events --
function onStateChange(e) {
  const st = e.data;
  S.ui.state = st;
  emit('player:state', st);
  if (st === PLAYING) {
    clearTimeout(stallTimer);
    clearOverlay();
    onPlaying();
  } else if (st === ENDED) {
    onEnded();
  }
  applyNativeFlags();
}

function onPlaying() {
  syncFromPlayer();
  if (S.current && rateAppliedFor !== S.current.id) {
    rateAppliedFor = S.current.id;
    try { if (S.settings.rate !== 1) yt.setPlaybackRate(S.settings.rate); } catch { /* ignore */ }
  }
}

/** The IFrame player knows the canonical title / channel; adopt them. */
function syncFromPlayer() {
  let d;
  try { d = yt.getVideoData && yt.getVideoData(); } catch { return; }
  if (!d || !d.video_id) return;
  if (!S.current || d.video_id !== S.current.id) {
    if (S.native) adoptNativeTrack(d);
    return;
  }
  const patch = {};
  if (d.title && d.title !== S.current.title) patch.title = d.title;
  if (d.author && d.author !== S.current.channel) patch.channel = d.author;
  let dur = 0;
  try { dur = yt.getDuration() || 0; } catch { /* ignore */ }
  if (dur > 0 && !d.isLive && S.current.duration !== Math.round(dur)) patch.duration = Math.round(dur);
  if (d.isLive && S.current.live_status !== 'is_live') patch.live_status = 'is_live';
  if (Object.keys(patch).length) {
    Object.assign(S.current, patch);
    updateHistoryMeta(S.current.id, patch);
    persistCurrent();
    emit('current', S.current);
  }
}

function onEnded() {
  if (S.native) return nativeEnded();
  if (hooks.active() && hooks.ended) { hooks.ended(); return; }       // in a room the host (or a fallback timer) advances
  playNext({ auto: true });
}

const ERRORS = {
  2: { title: 'This video link looks invalid', text: 'The video ID is not valid.', skip: true },
  5: { title: 'The player hit an error', text: 'YouTube reported an HTML5 player error.', retry: true },
  100: { title: 'Video unavailable', text: 'This video was removed, made private, or does not exist.', skip: true },
  101: { title: "Can't be played here", text: 'The owner has disabled playback on other websites. You can still watch it on YouTube.', skip: true, yt: true },
  150: { title: "Can't be played here", text: 'The owner has disabled playback on other websites (or it is age-restricted). You can still watch it on YouTube.', skip: true, yt: true },
  153: { title: 'Player configuration error', text: 'YouTube could not verify this site. Reload the page; if it persists, open the video on YouTube.', yt: true },
};
let errorRetries = 0;

function onError(e) {
  const code = e.data;
  const info = ERRORS[code] || { title: 'Playback error', text: `YouTube returned error ${code}.`, skip: true, yt: true };
  const id = S.current?.id;
  if (info.retry && errorRetries < 1 && id) {
    errorRetries++;
    setTimeout(() => { if (S.current?.id === id) loadNow({ id, start: S.ui.time || 0, autoplay: true }); }, 1200);
    return;
  }
  if (id) unplayable.add(id);
  emit('player:error', { code, id });

  const actions = [];
  if (info.yt) actions.push({ label: 'Watch on YouTube', primary: true, onClick: () => openOnYouTube() });
  if (info.skip && hasNext()) {
    let n = 6;
    const skipBtn = { label: `Skip now`, onClick: () => { clearOverlay(); playNext({ auto: true }); } };
    const cancel = { label: 'Stay here', onClick: () => { clearInterval(skipTimer); const c = els.overlay.querySelector('.ov-count'); if (c) c.remove(); } };
    actions.push(skipBtn, cancel);
    showOverlay({ icon: 'alert', title: info.title, text: info.text, actions, countdown: `Skipping to the next track in ${n}s` });
    clearInterval(skipTimer);
    skipTimer = setInterval(() => {
      n -= 1;
      const c = els.overlay.querySelector('.ov-count');
      if (n <= 0) { clearInterval(skipTimer); clearOverlay(); playNext({ auto: true }); }
      else if (c) c.textContent = `Skipping to the next track in ${n}s`;
    }, 1000);
  } else {
    if (info.retry) actions.push({ label: 'Try again', primary: true, onClick: () => { clearOverlay(); errorRetries = 0; loadNow({ id, start: 0, autoplay: true }); } });
    showOverlay({ icon: 'alert', title: info.title, text: info.text, actions });
  }
}

// ------------------------------------------------------------- the overlay --
export function showOverlay({ icon: ic = 'info', title, text, actions = [], countdown = null }) {
  if (!els.overlay) return;
  clear(els.overlay);
  els.overlay.append(h('div', { class: 'ov-card' },
    icon(ic, 36),
    h('h3', null, title),
    text && h('p', null, text),
    countdown && h('p', { class: 'ov-count' }, countdown),
    h('div', { class: 'ov-actions' }, actions.map((a) => h('button', { class: `btn ${a.primary ? 'btn-primary' : ''}`, onClick: a.onClick }, a.label)))));
  els.overlay.hidden = false;
}

export function clearOverlay() {
  clearInterval(skipTimer);
  if (!els.overlay) return;
  els.overlay.hidden = true;
  clear(els.overlay);
}

export function openOnYouTube(item = S.current) {
  if (!item) return;
  let t = 0;
  try { t = ready ? yt.getCurrentTime() : 0; } catch { /* ignore */ }
  window.open(watchUrl(item.id, t > 5 ? t : 0), '_blank', 'noopener');
}

// ----------------------------------------------------------------- loading --
function loadNow({ id, start = 0, end = null, autoplay = true }) {
  const run = () => {
    clearOverlay();
    const args = { videoId: id };
    if (start) args.startSeconds = start;
    if (end) args.endSeconds = end;
    try {
      if (autoplay) yt.loadVideoById(args); else yt.cueVideoById(args);
    } catch (err) {
      console.error('load failed', err);
    }
    clearTimeout(stallTimer);
    if (autoplay) {
      stallTimer = setTimeout(() => {
        if (S.current?.id !== id) return;
        let st = -1;
        try { st = yt.getPlayerState(); } catch { /* ignore */ }
        if (st === PLAYING || st === BUFFERING || st === PAUSED) return;
        showOverlay({
          icon: 'play', title: 'Press play to start',
          text: 'Your browser blocked autoplay, or YouTube is slow to respond.',
          actions: [
            { label: 'Play', primary: true, onClick: () => { clearOverlay(); try { yt.playVideo(); } catch { /* ignore */ } } },
            { label: 'Open on YouTube', onClick: () => openOnYouTube() },
          ],
        });
      }, 7000);
    }
  };
  if (!ready) pendingLoad = run; else run();
}

function isGeneric(title) { return !title || title === 'YouTube video'; }

async function ensureMeta(id) {
  const m = await getMeta(id);
  if (!m || S.current?.id !== id) return;
  const patch = {};
  if (isGeneric(S.current.title) && m.title) patch.title = m.title;
  if (!S.current.channel && m.channel) patch.channel = m.channel;
  if (Object.keys(patch).length) {
    Object.assign(S.current, patch);
    updateHistoryMeta(id, patch);
    persistCurrent();
    emit('current', S.current);
  }
}

/**
 * Play a video. opts: start/end seconds, keepCtx (stay inside the current playlist), fromBack, autoplay.
 */
export function playItem(raw, opts = {}) {
  const item = normItem(raw);
  if (!item) return;
  const { start = null, end = null, keepCtx = false, fromBack = false, autoplay = true } = opts;
  const basis = S.current?.id || null;

  if (S.native) { leaveNative(); }
  if (S.current && S.current.id === item.id && !opts.force) {
    // already loaded: just seek / resume instead of reloading the iframe
    if (start != null) seekTo(start);
    if (autoplay && ready) { try { yt.playVideo(); } catch { /* ignore */ } }
    return;
  }
  if (S.current && S.current.id !== item.id && !fromBack) {
    S.back.push(S.current);
    if (S.back.length > 60) S.back.shift();
  }
  const inCtx = syncCtxIndex(item.id);
  if (S.ctx && !inCtx && !keepCtx) setCtx(null);

  errorRetries = 0;
  rateAppliedFor = null;
  S.current = { ...item, start, end };
  S.ui.time = 0;
  S.ui.dur = item.duration || 0;
  addHistory(item);
  persistCurrent();
  loadNow({ id: item.id, start: start || 0, end, autoplay });
  emit('current', S.current);
  updateMediaSession();
  if (isGeneric(item.title)) ensureMeta(item.id);
  scheduleRelated();
  if (!opts.fromRoom && hooks.active() && hooks.load) {
    hooks.load(S.current, { start: start || 0, auto: !!opts.auto, basis, autoplay });
  }
}

// ---------------------------------------------------------------- controls --
export function play() { if (ready && S.current) { try { yt.playVideo(); } catch { /* ignore */ } } }
export function pause() { if (ready) { try { yt.pauseVideo(); } catch { /* ignore */ } } }

export function togglePlay() {
  if (!ready || !S.current) return;
  let st = -1;
  try { st = yt.getPlayerState(); } catch { return; }
  if (st === PLAYING || st === BUFFERING) yt.pauseVideo();
  else if (st === ENDED) { yt.seekTo(0, true); yt.playVideo(); }
  else yt.playVideo();
}

export function seekTo(sec) { if (ready) { try { yt.seekTo(Math.max(0, sec), true); } catch { /* ignore */ } } }
export function seekBy(delta) {
  if (!ready) return;
  try { seekTo(clamp(yt.getCurrentTime() + delta, 0, (yt.getDuration() || 1e9))); } catch { /* ignore */ }
}

export function setVolume(v) {
  v = clamp(Math.round(v), 0, 100);
  if (ready) {
    try {
      yt.setVolume(v);
      if (v > 0 && yt.isMuted()) yt.unMute();
    } catch { /* ignore */ }
  }
  saveSettings({ volume: v, muted: v === 0 });
}

export function toggleMute() {
  if (!ready) return;
  try {
    if (yt.isMuted()) {
      yt.unMute();
      saveSettings({ muted: false });
      if (S.settings.volume === 0) setVolume(50);
    } else {
      yt.mute();
      saveSettings({ muted: true });
    }
  } catch { /* ignore */ }
}

export function availableRates() {
  try { const r = yt.getAvailablePlaybackRates(); if (r && r.length) return r; } catch { /* ignore */ }
  return [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
}
export function setRate(rate) {
  if (ready) { try { yt.setPlaybackRate(rate); } catch { /* ignore */ } }
  saveSettings({ rate });
}

export function toggleFullscreen() {
  const el = els.shell;
  if (!el) return;
  if (document.fullscreenElement) document.exitFullscreen();
  else el.requestFullscreen?.().catch(() => {});
}

// -------------------------------------------------------- ticking / progress --
function tick() {
  if (!ready || !yt.getPlayerState) return;
  let st, cur, dur, vol, muted, live = false;
  try {
    st = yt.getPlayerState();
    cur = yt.getCurrentTime() || 0;
    dur = yt.getDuration() || 0;
    vol = yt.getVolume();
    muted = yt.isMuted();
    live = !!(yt.getVideoData && yt.getVideoData().isLive);
  } catch { return; }
  S.ui.state = st;
  S.ui.time = cur;
  S.ui.dur = dur;
  S.ui.live = live || S.current?.live_status === 'is_live';
  if (S.current && S.current.id && S.ui.state === PLAYING && Date.now() - lastPosSave > 5000) {
    lastPosSave = Date.now();
    persistCurrent(cur);
  }
  // the native YouTube controls can change volume / mute: stay in sync
  if (typeof vol === 'number' && (vol !== S.settings.volume || muted !== S.settings.muted)) {
    S.settings.volume = vol;
    S.settings.muted = muted;
    saveSettings({});
  }
  emit('tick', { state: st, time: cur, dur, live: S.ui.live });
}

// ------------------------------------------------------- playlist context --
export function setCtx(ctx) {
  S.ctx = ctx;
  persistCtx();
  emit('ctx');
}

/** Find id in the playlist context and move its pointer; returns whether it is part of it. */
function syncCtxIndex(id) {
  const c = S.ctx;
  if (!c) return false;
  let idx = c.items.findIndex((it, i) => i >= Math.max(0, c.index) && it.id === id);
  if (idx < 0) idx = c.items.findIndex((it) => it.id === id);
  if (idx < 0) return false;
  if (c.index !== idx) { c.index = idx; persistCtx(); emit('ctx'); }
  (c.played ||= []).push(idx);
  if (c.played.length > 500) c.played.shift();
  return true;
}

function ctxFromData(data) {
  return {
    id: data.id, title: data.title, channel: data.channel, thumbnail: data.thumbnail,
    items: data.items.map(normItem).filter(Boolean), index: -1, played: [],
    hasMore: !!data.has_more, nextStart: data.next_start, isMix: !!data.is_mix, total: data.count ?? null,
  };
}

/** Start playing a playlist payload from /api/playlist. */
export function startPlaylist(data, { index = 0, shuffle = false } = {}) {
  const ctx = ctxFromData(data);
  if (!ctx.items.length) { toast('That playlist has no playable videos.'); return; }
  if (shuffle) {
    saveSettings({ shuffle: true });
    index = Math.floor(Math.random() * ctx.items.length);
  }
  index = clamp(index, 0, ctx.items.length - 1);
  ctx.index = index;
  setCtx(ctx);
  playItem(ctx.items[index], { keepCtx: true, force: true });
  toast(`Playing "${ctx.title}"`);
}

/** Make `listId` the active context without interrupting what is playing (deep links). */
export async function openPlaylistContext(listId, { seed = null, index = null } = {}) {
  if (S.ctx && S.ctx.id === listId && !S.ctx.native) { if (seed) syncCtxIndex(seed); return S.ctx; }
  try {
    const data = await api('/api/playlist', { list: listId, v: seed, limit: 100 });
    const ctx = ctxFromData(data);
    if (!ctx.items.length) return null;
    const at = seed ? ctx.items.findIndex((i) => i.id === seed) : -1;
    ctx.index = at >= 0 ? at : (index != null ? clamp(index - 1, 0, ctx.items.length - 1) : -1);
    setCtx(ctx);
    return ctx;
  } catch (err) {
    if (err?.name === 'AbortError') return null;
    toast("Couldn't load that playlist's tracks", {
      timeout: 7000,
      action: { label: "Use YouTube's playlist player", onClick: () => startNativePlaylist(listId, Math.max(0, (index || 1) - 1)) },
    });
    return null;
  }
}

export async function loadMoreCtx() {
  const c = S.ctx;
  if (!c || !c.hasMore || c.loading || c.native) return;
  c.loading = true;
  try {
    const data = await api('/api/playlist', { list: c.id, start: c.nextStart, limit: 100, v: c.isMix ? c.items[0]?.id : null });
    const known = new Set(c.items.map((i) => i.id));
    c.items.push(...data.items.map(normItem).filter((i) => i && !known.has(i.id)));
    c.hasMore = !!data.has_more;
    c.nextStart = data.next_start;
  } catch { c.hasMore = false; }
  finally {
    c.loading = false;
    persistCtx();
    emit('ctx');
  }
}

// ------------------------------------------------------ YouTube-native lists --
/** Fallback when the backend can't read a playlist: let YouTube's own player run it. */
export function startNativePlaylist(listId, index = 0) {
  const run = () => {
    S.native = { listId };
    S.current = { id: '', kind: 'video', title: 'YouTube playlist', channel: '', thumbnail: '', start: null };
    S.ctx = { id: listId, title: 'YouTube playlist', items: [], index: 0, native: true, played: [] };
    clearOverlay();
    try {
      yt.loadPlaylist({ listType: 'playlist', list: listId, index, startSeconds: 0 });
      applyNativeFlags();
    } catch (err) { console.error(err); }
    emit('current', S.current);
    emit('ctx');
  };
  if (!ready) pendingLoad = run; else run();
}

function leaveNative() {
  S.native = null;
  if (S.ctx?.native) S.ctx = null;
  emit('ctx');
}

function applyNativeFlags() {
  if (!ready || !S.native) return;
  try { yt.setShuffle(!!S.settings.shuffle); yt.setLoop(S.settings.loop === 'all'); } catch { /* ignore */ }
}

function adoptNativeTrack(d) {
  let ids = [], idx = 0;
  try { ids = yt.getPlaylist() || []; idx = yt.getPlaylistIndex(); } catch { /* ignore */ }
  const item = normItem({ id: d.video_id, title: d.title, channel: d.author });
  if (S.current?.id && S.current.id !== item.id) S.back.push(S.current);
  S.current = { ...item };
  addHistory(item);
  if (ids.length && (!S.ctx || S.ctx.items.length !== ids.length)) {
    S.ctx = {
      ...(S.ctx || {}), id: S.native?.listId, title: 'YouTube playlist', native: true, index: idx, played: [],
      items: ids.map((id) => ({ ...normItem({ id }), title: id === item.id ? item.title : '' })),
    };
    // fill in titles for the upcoming tracks in the background
    ids.slice(idx, idx + 12).forEach((id) => getMeta(id).then((m) => {
      const slot = S.ctx?.items.find((i) => i.id === id);
      if (slot && m && !slot.title) { slot.title = m.title; slot.channel = m.channel || ''; emit('ctx'); }
    }));
  } else if (S.ctx) {
    S.ctx.index = idx;
  }
  persistCurrent();
  emit('current', S.current);
  emit('ctx');
  updateMediaSession();
  scheduleRelated();
}

function nativeEnded() {
  let ids = [], idx = 0;
  try { ids = yt.getPlaylist() || []; idx = yt.getPlaylistIndex(); } catch { /* ignore */ }
  if (S.settings.loop === 'one') { seekTo(0); play(); return; }
  if (idx >= ids.length - 1 && S.settings.loop !== 'all') {      // last video: fall back to autoplay
    leaveNative();
    playNext({ auto: true });
  }
}

// --------------------------------------------------------------- next / prev --
function hasNext() {
  if (S.queue.length) return true;
  if (S.ctx && (S.ctx.index + 1 < S.ctx.items.length || S.ctx.hasMore || S.settings.loop === 'all')) return true;
  return !!S.settings.autoplay;
}

function pickShuffleIndex(c) {
  const played = new Set(c.played || []);
  let pool = c.items.map((_, i) => i).filter((i) => i !== c.index && !played.has(i));
  if (!pool.length && S.settings.loop === 'all') { c.played = []; pool = c.items.map((_, i) => i).filter((i) => i !== c.index); }
  return pool.length ? pool[Math.floor(Math.random() * pool.length)] : -1;
}

async function pickNext() {
  for (let attempts = 0; attempts < 6; attempts++) {
    let found = null;
    if (S.queue.length) {
      const i = S.settings.shuffle ? Math.floor(Math.random() * S.queue.length) : 0;
      found = { item: queue.takeAt(i), keepCtx: true };
      if (S.settings.loop === 'all' && !S.ctx && S.current) queue.add(S.current);      // rotate the queue
    } else if (S.ctx && S.ctx.items.length) {
      const c = S.ctx;
      let nextIdx = S.settings.shuffle ? pickShuffleIndex(c) : c.index + 1;
      if (nextIdx >= c.items.length && c.hasMore) {
        await loadMoreCtx();
        nextIdx = S.settings.shuffle ? pickShuffleIndex(c) : c.index + 1;
      }
      if (nextIdx < 0 || nextIdx >= c.items.length) {
        if (S.settings.loop === 'all') { nextIdx = 0; c.played = []; } else nextIdx = -1;
      }
      if (nextIdx >= 0) { c.index = nextIdx; found = { item: c.items[nextIdx], keepCtx: true }; }
    }
    if (!found && S.settings.autoplay) {
      const r = await nextRelated();
      if (r) found = { item: r, keepCtx: false };
    }
    if (!found) return null;
    if (unplayable.has(found.item.id)) continue;          // skip things that already failed this session
    return found;
  }
  return null;
}

export async function playNext({ auto = false } = {}) {
  if (S.native && !auto) { try { yt.nextVideo(); } catch { /* ignore */ } return true; }
  if (auto && S.settings.loop === 'one') { seekTo(0); play(); return true; }
  if (!auto) toast.last = null;
  const next = await pickNext();
  if (next) {
    playItem(next.item, { keepCtx: next.keepCtx, force: next.item.id === S.current?.id, auto });
    return true;
  }
  if (!auto) toast('Nothing queued next. Add something to the queue or turn on Autoplay.');
  return false;
}

export function playPrev() {
  if (S.native) { try { yt.previousVideo(); } catch { /* ignore */ } return; }
  let cur = 0;
  try { cur = ready ? yt.getCurrentTime() : 0; } catch { /* ignore */ }
  if (cur > 3) { seekTo(0); play(); return; }
  if (S.back.length) {
    playItem(S.back.pop(), { fromBack: true, keepCtx: true });
  } else if (S.ctx && S.ctx.index > 0) {
    playItem(S.ctx.items[S.ctx.index - 1], { keepCtx: true });
  } else {
    seekTo(0);
    play();
  }
}

export function playQueueAt(i) {
  const item = queue.takeAt(i);
  if (item) playItem(item, { keepCtx: true });
}

export function playCtxAt(i) {
  const c = S.ctx;
  if (!c) return;
  if (c.native) { try { yt.playVideoAt(i); } catch { /* ignore */ } return; }
  if (c.items[i]) { c.index = i; playItem(c.items[i], { keepCtx: true, force: true }); }
}

/** Add to queue with feedback. */
export function enqueue(items, { next = false } = {}) {
  const n = queue.add(items, { next });
  if (n) {
    toast(next ? 'Will play next' : (n > 1 ? `Added ${n} videos to the queue` : 'Added to queue'), {
      action: { label: 'View queue', onClick: () => emit('ui:openQueue') },
    });
  }
  return n;
}

// ------------------------------------------------------------------ related --
function scheduleRelated() {
  clearTimeout(relatedTimer);
  relatedTimer = setTimeout(() => loadRelated(S.current), 1500);
}

export async function loadRelated(item, { force = false } = {}) {
  if (!item || !item.id) return;
  if (!force && S.related.for === item.id && !S.related.error) return;
  S.related = { for: item.id, items: [], loading: true };
  emit('related');
  try {
    const r = await api('/api/related', { id: item.id, title: item.title, uploader: item.channel, limit: 15 }, { wait: false, timeout: 40000 });
    if (S.current?.id !== item.id) return;
    S.related = { for: item.id, items: (r.items || []).map(normItem).filter(Boolean), source: r.source };
  } catch {
    if (S.current?.id !== item.id) return;
    S.related = { for: item.id, items: [], error: true };
  }
  emit('related');
}

async function nextRelated() {
  const cur = S.current;
  if (!cur) return null;
  if (!(S.related.for === cur.id && S.related.items.length)) {
    try {
      const r = await api('/api/related', { id: cur.id, title: cur.title, uploader: cur.channel, limit: 15 }, { timeout: 40000 });
      S.related = { for: cur.id, items: (r.items || []).map(normItem).filter(Boolean), source: r.source };
    } catch { return null; }
  }
  const recent = new Set(S.history.slice(0, 30).map((h2) => h2.id));
  const list = S.related.items.filter((i) => i.id !== cur.id && !unplayable.has(i.id));
  const pick = list.find((i) => !recent.has(i.id)) || list[0];
  if (pick) {
    S.related.items = S.related.items.filter((i) => i.id !== pick.id);
    emit('related');
  }
  return pick || null;
}

// ----------------------------------------------------------------- the shell --
const isNarrow = () => window.matchMedia('(max-width: 1000px)').matches;

/** Route of the watch page for whatever is playing right now. */
export function currentWatchHref() {
  const c = S.current;
  if (!c?.id) return null;
  return href(routes.watch({
    id: c.id, list: S.ctx && !S.ctx.native ? S.ctx.id : null, index: S.ctx && S.ctx.index >= 0 ? S.ctx.index + 1 : null,
  }));
}

/** Leave the miniplayer and go to the full watch page. */
export function openWatchPage() {
  const to = currentWatchHref();
  if (!to) return;
  S.ui.pip = false;
  if (S.settings.miniHidden) saveSettings({ miniHidden: false });
  navigate(to);
}

/**
 * Miniplayer ("picture in picture") toggle - the button in the player bar, the button on the watch page and
 * the `i` key all end up here.
 *   - on the watch page the player floats into the corner while the page stays exactly where it is;
 *   - on every other page the player is already a floating miniplayer, so it goes back to the full view
 *     (or reappears if it had been hidden).
 */
export function togglePip(force) {
  if (!S.current?.id && !S.native) { toast('Start a video first, then pop it out with the miniplayer.', { timeout: 2500 }); return; }
  if (S.ui.route === 'watch') {
    const want = typeof force === 'boolean' ? force : !S.ui.pip;
    if (want === S.ui.pip) return;
    S.ui.pip = want;
    if (want && S.settings.miniHidden) saveSettings({ miniHidden: false });
    emit('pip', want);
    syncShell();
    return;
  }
  if (S.settings.miniHidden) { saveSettings({ miniHidden: false }); syncShell(); return; }
  if (force === true) return;                 // already floating
  openWatchPage();
}

export const isPip = () => !!S.ui.pip;

/** Position the single persistent player: over the watch-page slot, or as a floating mini player. */
export function syncShell() {
  const shell = els.shell;
  if (!shell || document.fullscreenElement || S.ui.dragging) return;
  shell.classList.toggle('empty', !S.current);
  const slot = S.ui.route === 'watch' && !S.ui.pip ? $('#playerSlot') : null;
  if (S.ui.route === 'watch' && !S.ui.pip && !slot) return;          // the page is still being built
  if (slot) {
    const rect = slot.getBoundingClientRect();
    shell.dataset.mode = 'watch';
    shell.classList.toggle('is-short', slot.classList.contains('short'));
    if (isNarrow()) {                                   // pinned under the header while the page scrolls (like mobile YouTube)
      const top = $('#topbar')?.offsetHeight || 56;
      Object.assign(shell.style, { position: 'fixed', top: `${top}px`, left: `${rect.left}px`, width: `${rect.width}px`, height: `${rect.height}px`, right: 'auto', bottom: 'auto' });
    } else {
      Object.assign(shell.style, { position: 'absolute', top: `${rect.top + window.scrollY}px`, left: `${rect.left + window.scrollX}px`, width: `${rect.width}px`, height: `${rect.height}px`, right: 'auto', bottom: 'auto' });
    }
  } else {
    shell.dataset.mode = S.settings.miniHidden || !S.current ? 'hidden' : 'mini';
    shell.dataset.corner = ['tl', 'tr', 'bl', 'br'].includes(S.settings.miniCorner) ? S.settings.miniCorner : 'br';
    shell.classList.remove('is-short');
    Object.assign(shell.style, { position: '', top: '', left: '', width: '', height: '', right: '', bottom: '' });
  }
}

// -------------------------------------------------------------- media session --
function updateMediaSession() {
  if (!('mediaSession' in navigator) || !S.current?.id) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: S.current.title || 'YouTube video', artist: S.current.channel || '',
      artwork: [{ src: S.current.thumbnail || thumbFor(S.current.id), sizes: '320x180', type: 'image/jpeg' }],
    });
  } catch { /* ignore */ }
}

function bindMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const set = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch { /* unsupported */ } };
  set('play', play);
  set('pause', pause);
  set('previoustrack', playPrev);
  set('nexttrack', () => playNext());
  set('seekbackward', () => seekBy(-10));
  set('seekforward', () => seekBy(10));
  set('seekto', (d) => { if (d.seekTime != null) seekTo(d.seekTime); });
  on('current', updateMediaSession);
}

export { PLAYING, PAUSED, ENDED, BUFFERING, CUED, uid };
