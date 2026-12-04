// Watch Together - the client side engine (no DOM in here; roomui.js draws everything).
//
// One authoritative state lives on the server: { video, playing, pos, at, rate }. Everything a person does with
// the player (play, pause, seek, speed, picking another video) is sent to the server, which broadcasts the new
// state to the whole room; every browser then makes its own player match that state. "Where should the video be
// right now" is computed from the server clock, so network delay does not make people drift apart.
import { S, on, emit, queue, setQueueHook } from './state.js';
import { backend, ensureBackend } from './api.js';
import { store, uid } from './util.js';
import { toast } from './toast.js';
import {
  hooks, playItem, playNext, getYT, isReady, setRate, openPlaylistContext, showOverlay, clearOverlay,
  PLAYING, PAUSED, BUFFERING, ENDED,
} from './player.js';

// ------------------------------------------------------------------ state --
export const R = {
  code: null, token: null, mid: null, name: '',
  members: [], host: null, locked: false,
  state: null,                 // the room's playback state as last heard from the server
  chat: [], status: 'idle',    // idle | connecting | live | reconnecting
  board: [],                   // whiteboard strokes (kept up to date by board.js)
  offset: 0,                   // server clock minus local clock, in ms
};

export const roomActive = () => !!R.code;
export const isHost = () => !!R.mid && R.host === R.mid;
const serverNow = () => Date.now() + R.offset;

const SESSION_KEY = 'ytp.room';
const session = {
  get() { try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); } catch { return null; } },
  set(v) { try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(v)); } catch { /* private mode */ } },
  clear() { try { sessionStorage.removeItem(SESSION_KEY); } catch { /* ignore */ } },
};

export class RoomFail extends Error {
  constructor(code, message, status = 0) { super(message); this.code = code; this.status = status; }
}

export function myName() {
  let n = store.get('ytp.name');
  if (!n) { n = `Guest ${Math.floor(1000 + Math.random() * 9000)}`; store.set('ytp.name', n); }
  return n;
}
export const cleanName = (n) => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 24) || myName();

function newToken() {
  try {
    const a = new Uint8Array(24);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
  } catch { return `${uid()}${uid()}${uid()}`.replace(/[^A-Za-z0-9]/g, '').padEnd(24, 'x'); }
}

// ---------------------------------------------------------------- network --
async function request(method, path, body) {
  if (!(await ensureBackend())) throw new RoomFail('offline', 'The server could not be reached.');
  const init = { method, cache: 'no-store' };
  if (body) { init.headers = { 'Content-Type': 'text/plain;charset=UTF-8' }; init.body = JSON.stringify(body); }   // no CORS preflight
  let res;
  try { res = await fetch(`${backend.base}${path}`, init); } catch { throw new RoomFail('network', 'Could not reach the server. Check your connection.'); }
  let data = null;
  try { data = await res.json(); } catch { /* proxy error page */ }
  if (!res.ok) throw new RoomFail(data?.code || `http_${res.status}`, data?.error || `Request failed (${res.status}).`, res.status);
  return data;
}

/** Offset between this computer's clock and the server's, from the quickest of a few round trips. */
async function syncClock() {
  let best = null;
  for (let i = 0; i < 4; i++) {
    const t0 = Date.now();
    try {
      const r = await request('GET', '/api/room/time');
      const t1 = Date.now();
      const rtt = t1 - t0;
      if (!best || rtt < best.rtt) best = { rtt, off: r.now + rtt / 2 - t1 };
    } catch { break; }
  }
  if (best) R.offset = best.off;
}

export async function roomInfo(code) {
  return request('GET', `/api/room/info?code=${encodeURIComponent(code)}`);
}

// Events must reach the server in the order they happened (play, then seek, then pause ...).
let sendChain = Promise.resolve();
function send(type, payload = {}) {
  if (!R.code) return Promise.resolve(null);
  const job = sendChain.then(async () => {
    if (!R.code) return null;
    try {
      const res = await request('POST', '/api/room/event', { code: R.code, token: R.token, type, ...payload });
      if (res && res.ok === false) {
        if (res.state) applyState(res.state, { kind: 'reject', initial: true });
        if (res.queue) queue.setMirror(res.queue);
        if (res.error === 'locked') toast('Only the host can control playback in this room.');
        else if (res.error === 'rate_limited') toast('Slow down a little.', { timeout: 1500 });
      }
      return res;
    } catch (err) {
      if (err.code === 'not_member' || err.code === 'room_not_found') scheduleReconnect(0);
      return null;
    }
  });
  sendChain = job.catch(() => null);
  return job;
}

/** Signalling (WebRTC), drawing and reactions use their own ordered lane: a busy whiteboard must never delay play/pause. */
let fastChain = Promise.resolve();
export function sendFast(type, payload = {}) {
  if (!R.code) return Promise.resolve(null);
  const job = fastChain.then(async () => {
    if (!R.code) return null;
    try { return await request('POST', '/api/room/event', { code: R.code, token: R.token, type, ...payload }); }
    catch (err) {
      if (err.code === 'not_member' || err.code === 'room_not_found') scheduleReconnect(0);
      return null;
    }
  });
  fastChain = job.catch(() => null);
  return job;
}
export const sendRtc = (to, kind, data) => sendFast('rtc', { to, kind, data });
export const sendMedia = (media) => sendFast('media', media);
export const sendDraw = (payload) => sendFast('draw', payload);
export const sendReaction = (emoji) => sendFast('react', { emoji });

let iceCache = null;
/** STUN/TURN servers from the backend (cached; falls back to public STUN if the backend cannot be asked). */
export async function iceServers() {
  if (iceCache && iceCache.until > Date.now()) return iceCache.servers;
  try {
    const r = await request('GET', '/api/room/ice');
    iceCache = { servers: r.iceServers || [], until: Date.now() + 30 * 60e3 };
  } catch {
    iceCache = { servers: [{ urls: ['stun:stun.l.google.com:19302'] }], until: Date.now() + 60e3 };
  }
  return iceCache.servers;
}

// ------------------------------------------------------------ connection --
let es = null;
let connectSeq = 0;
let reconnectTimer = null;
let reconnectAttempt = 0;
let clockTimer = null;
let driftTimer = null;

function setStatus(status) {
  if (R.status === status) return;
  R.status = status;
  emit('room:status', status);
}

function closeStream() {
  connectSeq++;
  if (es) { es.close(); es = null; }
}

function openStream() {
  closeStream();
  const mySeq = connectSeq;
  const url = `${backend.base}/api/room/stream?code=${encodeURIComponent(R.code)}&token=${encodeURIComponent(R.token)}`;
  const src = new EventSource(url);
  es = src;
  const listen = (name, fn) => src.addEventListener(name, (e) => {
    if (mySeq !== connectSeq) return;
    try { fn(JSON.parse(e.data)); } catch (err) { console.error(`room:${name}`, err); }
  });
  listen('snapshot', (d) => { reconnectAttempt = 0; setStatus('live'); applySnapshot(d); });
  listen('state', (d) => applyState(d.state, { kind: d.kind, by: d.by }));
  listen('members', applyMembers);
  listen('queue', (d) => queue.setMirror(d.queue));
  listen('chat', addChat);
  listen('notice', (n) => emit('room:notice', n));
  listen('rtc', (d) => emit('room:rtc', d));
  listen('draw', (d) => emit('room:draw', d));
  listen('react', (d) => emit('room:react', d));
  src.onerror = () => {
    if (mySeq !== connectSeq) return;
    closeStream();
    scheduleReconnect();
  };
}

/** What the server needs to bring this room back to life if it was restarted (free hosts do that). */
function rejoinPayload() {
  const st = R.state;
  return {
    state: st && st.video ? { video: st.video, playing: !!st.playing, pos: expectedPos(st), rate: st.rate, list: st.list } : null,
    queue: S.queue.map(slimItem),
    host: isHost(), locked: R.locked,
    board: R.board.filter((st) => st.done).slice(-1500),
  };
}

function scheduleReconnect(delay = null) {
  if (!R.code) return;
  setStatus('reconnecting');
  clearTimeout(reconnectTimer);
  const wait = delay ?? Math.min(10000, 500 * 2 ** reconnectAttempt++);
  reconnectTimer = setTimeout(async () => {
    if (!R.code) return;
    try {
      const snap = await request('POST', '/api/room/join', { code: R.code, token: R.token, name: R.name, rejoin: rejoinPayload() });
      if (!R.code) return;
      applySnapshot(snap);
      openStream();
    } catch (err) {
      if (err.code === 'bad_code' || err.code === 'bad_token') { exitRoom(); toast('The room could not be restored.'); return; }
      scheduleReconnect();
    }
  }, wait);
}

// ------------------------------------------------------------- joining ----
function enter(snap, token, name) {
  R.code = snap.code;
  R.token = token;
  R.name = name;
  R.state = null;
  R.chat = [];
  R.members = [];
  R.board = [];
  session.set({ code: R.code, token, name });
  hooks.active = () => !!R.code;
  hooks.load = onLocalLoad;
  hooks.ended = onLocalEnded;
  setQueueHook(queueHook);
  playedSinceLoad = S.ui.state === PLAYING || S.ui.state === BUFFERING;       // a video that is already running counts
  setStatus('connecting');
  applySnapshot(snap);
  openStream();
  clearInterval(clockTimer);
  clockTimer = setInterval(() => { if (R.code) syncClock(); }, 60000);
  clearInterval(driftTimer);
  driftTimer = setInterval(driftCheck, 2000);
  emit('room:joined', R);
}

/** Create a room. Whatever is playing right now (and your queue) comes along. */
export async function createRoom(name) {
  if (R.code) await leaveRoom();
  name = cleanName(name);
  store.set('ytp.name', name);
  const token = newToken();
  await syncClock();
  const body = { token, name };
  if (S.current?.id) {
    const ps = S.ui.state;
    body.state = {
      video: slimItem(S.current), playing: ps === PLAYING || ps === BUFFERING, pos: S.ui.time || 0,
      rate: S.settings.rate, list: listRef(),
    };
  }
  if (S.queue.length) body.queue = S.queue.map(slimItem);
  const snap = await request('POST', '/api/room/create', body);
  enter(snap, token, name);
  return snap.code;
}

export async function joinRoom(code, name) {
  const wanted = String(code || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (R.code === wanted) return wanted;
  if (R.code) await leaveRoom();
  name = cleanName(name);
  store.set('ytp.name', name);
  const token = newToken();
  await syncClock();
  const snap = await request('POST', '/api/room/join', { code: wanted, token, name });
  enter(snap, token, name);
  // an empty room takes whatever the first person with a video is watching
  if (!snap.state?.video && S.current?.id) onLocalLoad(S.current, { start: S.ui.time || 0, auto: false, autoplay: true });
  return snap.code;
}

function exitRoom() {
  clearTimeout(reconnectTimer);
  clearInterval(clockTimer);
  clearInterval(driftTimer);
  closeStream();
  const wasIn = !!R.code;
  Object.assign(R, { code: null, token: null, mid: null, members: [], host: null, locked: false, state: null, chat: [], board: [] });
  session.clear();
  setQueueHook(null);
  if (wasIn) queue.reloadPersonal();
  setStatus('idle');
  emit('room:left');
}

export async function leaveRoom() {
  const { code, token } = R;
  exitRoom();
  if (code) { try { await request('POST', '/api/room/leave', { code, token }); } catch { /* the grace timer removes us anyway */ } }
}

/** After a page reload: slip back into the room this tab was in. */
export async function restoreSession() {
  const s = session.get();
  if (!s?.code || !s.token) return false;
  try {
    await syncClock();
    const snap = await request('POST', '/api/room/join', { code: s.code, token: s.token, name: s.name || myName(), rejoin: { state: null, queue: [] } });
    enter(snap, s.token, s.name || myName());
    return true;
  } catch (err) {
    session.clear();
    return false;
  }
}

// ----------------------------------------------------------- applying state --
function expectedPos(st = R.state) {
  if (!st?.video) return 0;
  let pos = st.pos || 0;
  if (st.playing) pos += Math.max(0, serverNow() - st.at) / 1000 * (st.rate || 1);
  const dur = st.video.duration;
  if (dur && pos > dur) pos = dur;
  return pos;
}

let lastRemoteAt = 0;          // when we last moved the player because of the room
const cmdAt = { play: 0, pause: 0, rate: 0 };   // when we last *commanded* the player ourselves; events right after are echoes, not people
let remoteSeek = null;         // { to, at }: the jump we made ourselves, so it is not mistaken for a scrub by the user
let lastLocalAt = 0;           // when we last told the room about something
let playedSinceLoad = false;   // has the current video actually started? (an autoplay-blocked pause must not pause everyone)

function applySnapshot(snap) {
  R.mid = snap.you;
  R.members = snap.members || [];
  R.host = snap.host;
  R.locked = !!snap.locked;
  if (snap.chat) { const have = new Set(R.chat.map((m) => m.id)); R.chat.push(...snap.chat.filter((m) => !have.has(m.id))); R.chat.sort((a, b) => a.id - b.id); }
  queue.setMirror(snap.queue);
  R.board = Array.isArray(snap.board) ? snap.board : R.board;
  R.state = null;                                    // a restarted server counts revisions from scratch
  applyState(snap.state, { kind: 'snapshot', initial: true });
  emit('room:members');
  emit('room:chat');
  emit('room:board');
}

function applyMembers(d) {
  R.members = d.members || [];
  R.host = d.host;
  R.locked = !!d.locked;
  emit('room:members');
}

function addChat(m) {
  if (R.chat.some((x) => x.id === m.id)) return;
  R.chat.push(m);
  if (R.chat.length > 300) R.chat.shift();
  emit('room:chat', m);
}

function applyState(st, meta = {}) {
  if (!st) return;
  if (R.state && !meta.initial && st.rev < R.state.rev) return;       // an older broadcast overtaken by a newer one
  R.state = st;
  emit('room:state', st);
  if (meta.by && meta.by !== R.mid) emit('room:action', { by: meta.by, kind: meta.kind, state: st });
  const ownEcho = meta.by === R.mid && !meta.initial && (meta.kind !== 'load' || S.current?.id === st.video?.id);
  if (ownEcho) return;                                                         // our own echo: the player already did it
  syncLocal({ kind: meta.kind, initial: !!meta.initial });
}

function loadRemote(st) {
  playedSinceLoad = false;
  lastRemoteAt = Date.now();
  const start = expectedPos(st);
  playItem(st.video, { start: start > 1 ? start : 0, autoplay: !!st.playing, force: true, fromRoom: true, keepCtx: false });
  if (st.list?.id) openPlaylistContext(st.list.id, { seed: st.video.id, index: st.list.index != null ? st.list.index + 1 : null }).catch(() => {});
  if (Math.abs((st.rate || 1) - S.settings.rate) > 0.01) { cmdAt.rate = Date.now(); setRate(st.rate || 1); }
}

/** Make this browser's player match the room's state. */
function syncLocal({ kind = 'sync', initial = false } = {}) {
  const st = R.state;
  if (!R.code || !st?.video) return;
  const cur = S.current;
  if (!cur?.id || cur.id !== st.video.id) { loadRemote(st); return; }
  if (!isReady()) return;
  const yt = getYT();
  let ps, local;
  try { ps = yt.getPlayerState(); local = yt.getCurrentTime() || 0; } catch { return; }
  const target = expectedPos(st);
  const tolerance = initial || kind === 'seek' || kind === 'reject' ? 0.7 : 1.5;
  try {
    if (!st.playing) {
      if (ps === PLAYING || ps === BUFFERING) { lastRemoteAt = cmdAt.pause = Date.now(); yt.pauseVideo(); }
      if (Math.abs(local - st.pos) > 0.7) { lastRemoteAt = Date.now(); remoteSeek = { to: st.pos, at: Date.now() }; yt.seekTo(st.pos, true); }
    } else {
      if (Math.abs(local - target) > tolerance) { lastRemoteAt = Date.now(); remoteSeek = { to: target, at: Date.now() }; yt.seekTo(target, true); }
      if (ps !== PLAYING && ps !== BUFFERING) { lastRemoteAt = cmdAt.play = Date.now(); yt.playVideo(); watchForBlockedPlay(); }
    }
    if (Math.abs((st.rate || 1) - S.settings.rate) > 0.01) { lastRemoteAt = cmdAt.rate = Date.now(); setRate(st.rate || 1); }
  } catch { /* the player is mid-load; the next state or drift check will catch up */ }
}

/** Browsers refuse to start sound without a click. If that happens, ask for the click instead of staying silent. */
function watchForBlockedPlay() {
  const id = S.current?.id;
  setTimeout(() => {
    if (!R.code || !R.state?.playing || S.current?.id !== id || !isReady()) return;
    let ps = -1;
    try { ps = getYT().getPlayerState(); } catch { return; }
    if (ps === PLAYING || ps === BUFFERING) return;
    showOverlay({
      icon: 'play', title: 'Press play to join in',
      text: 'Your browser blocked autoplay. One click and you are back in sync with the room.',
      actions: [{ label: 'Play', primary: true, onClick: () => { clearOverlay(); try { getYT().playVideo(); } catch { /* ignore */ } } }],
    });
  }, 2500);
}

// ------------------------------------------------- noticing what *I* did ----
const synced = () => !!R.code && R.status === 'live' && !!R.state?.video && S.current?.id === R.state.video.id;

function slimItem(it) {
  return {
    id: it.id, title: it.title, channel: it.channel, channel_id: it.channel_id, channel_handle: it.channel_handle,
    duration: it.duration, thumbnail: it.thumbnail, live_status: it.live_status, is_short: it.is_short,
    view_count: it.view_count, timestamp: it.timestamp,
    by: it.by || '', by_mid: it.by_mid || null,        // who queued it (the server sets this itself for new items)
  };
}

function listRef() {
  const c = S.ctx && !S.ctx.native ? S.ctx : null;
  return c ? { id: c.id, index: c.index >= 0 ? c.index : null } : null;
}

const localPos = () => { try { return getYT().getCurrentTime() || 0; } catch { return S.ui.time || 0; } };

/** Optimistic local copy of the state, so our own drift check does not fight a change the server has not echoed yet. */
function setOptimistic(patch) {
  if (!R.state) return;
  R.state = { ...R.state, ...patch, at: serverNow() };
}

function onLocalLoad(cur, { start = 0, auto = false, autoplay = true } = {}) {
  playedSinceLoad = false;
  lastLocalAt = Date.now();
  const list = listRef();
  send('load', {
    item: slimItem(cur), start, force: !auto, basis: R.state?.video?.id ?? null,
    playing: autoplay !== false, list: list?.id ?? null, index: list?.index ?? null,
  });
  R.state = { ...(R.state || { rev: 0, rate: 1 }), video: slimItem(cur), playing: autoplay !== false, pos: start, at: serverNow(), list };
}

function onLocalEnded() {
  const vid = S.current?.id;
  if (!vid || !R.state?.video || R.state.video.id !== vid) return;
  const advance = async () => {
    if (!R.code || S.current?.id !== vid || R.state?.video?.id !== vid) return;     // somebody already moved on
    try { if (getYT().getPlayerState() !== ENDED) return; } catch { return; }
    const went = await playNext({ auto: true });
    if (!went) send('ended', { vid });
  };
  if (isHost()) advance();
  else setTimeout(advance, 4500);          // the host leads; if the host is gone, anybody may take over
}

on('player:state', (ps) => {
  if (!synced()) return;
  const now = Date.now();
  if (ps === PLAYING) {
    playedSinceLoad = true;
    if (!R.state.playing && now - cmdAt.pause > 500) {          // (a late "playing" right after we paused on the room's orders is stale)
      const pos = localPos();
      lastLocalAt = Date.now();
      setOptimistic({ playing: true, pos });
      send('play', { pos, vid: S.current.id });
    }
  } else if (ps === PAUSED) {
    if (R.state.playing && playedSinceLoad && now - cmdAt.play > 500) {
      const pos = localPos();
      lastLocalAt = Date.now();
      setOptimistic({ playing: false, pos });
      send('pause', { pos, vid: S.current.id });
    }
  }
});

on('player:rate', (rate) => {
  if (!synced() || Math.abs((R.state.rate || 1) - rate) < 0.01 || Date.now() - cmdAt.rate < 500) return;
  lastLocalAt = Date.now();
  setOptimistic({ rate, pos: expectedPos(), at: serverNow() });
  send('rate', { rate });
});

// A jump in the position that time alone cannot explain means somebody (you) dragged the scrubber.
let lastTick = null;
let seekTimer = null;
on('tick', ({ state, time }) => {
  const now = Date.now();
  const prev = lastTick;
  const vid = S.current?.id;
  lastTick = { at: now, time, state, vid };
  if (!prev || prev.vid !== vid || !synced() || (state !== PLAYING && state !== PAUSED && state !== BUFFERING)) return;
  const dt = (now - prev.at) / 1000;
  if (dt > 3) return;                                              // throttled background tab: no baseline to compare with
  const advance = prev.state === PLAYING ? dt * (S.settings.rate || 1) : 0;
  const jump = time - prev.time - advance;
  if (Math.abs(jump) < 1.5) return;
  if (remoteSeek && now - remoteSeek.at < 5000 && Math.abs(time - remoteSeek.to) < 2.5) { remoteSeek = null; return; }   // that was us, obeying the room
  clearTimeout(seekTimer);
  seekTimer = setTimeout(() => {
    if (!synced()) return;
    const pos = localPos();
    lastLocalAt = Date.now();
    setOptimistic({ pos });
    send('seek', { pos, vid: S.current.id });
  }, 250);                                                         // a drag produces several jumps; send the last one
});

/** Playing is a promise: if we slipped away from the room's clock (slow buffering, throttled tab), jump back. */
function driftCheck() {
  if (!synced() || !R.state.playing || !isReady()) return;
  const now = Date.now();
  if (now - lastRemoteAt < 2500 || now - lastLocalAt < 2500) return;
  let ps, local;
  try { ps = getYT().getPlayerState(); local = getYT().getCurrentTime() || 0; } catch { return; }
  if (ps !== PLAYING) return;
  const target = expectedPos();
  if (Math.abs(local - target) > 2) {
    lastRemoteAt = now;
    remoteSeek = { to: target, at: now };
    try { getYT().seekTo(target, true); } catch { /* ignore */ }
  }
}

on('player:ready', () => { if (R.code) syncLocal({ initial: true }); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && R.code) { if (R.status !== 'live') scheduleReconnect(0); else syncLocal({ kind: 'sync' }); } });
window.addEventListener('online', () => { if (R.code && R.status !== 'live') scheduleReconnect(0); });

// -------------------------------------------------------------- queue sync --
const queueHook = {
  add: (items, next) => send('queue_add', { items: items.map(slimItem), next }),
  remove: (qid) => send('queue_remove', { qid }),
  take: (qid) => send('queue_take', { qid }),
  move: (qid, to) => send('queue_move', { qid, to }),
  clear: () => send('queue_clear'),
};

// ---------------------------------------------------------- people actions --
export function sendChat(text) { return send('chat', { text }); }
export function setLocked(locked) { return send('lock', { locked: !!locked }); }
export function makeHost(mid) { return send('host', { to: mid }); }
export function renameMe(name) {
  name = cleanName(name);
  store.set('ytp.name', name);
  R.name = name;
  const s = session.get();
  if (s) session.set({ ...s, name });
  if (R.code) send('rename', { name });
}

/** A link that opens straight into this room (works for anyone, nothing to install, nothing to pay). */
export function inviteLink(code = R.code) {
  const custom = store.get('ytp.api');
  const api = custom ? `?api=${encodeURIComponent(custom)}` : '';
  return `${location.origin}${location.pathname}${api}#/room/${code}`;
}

export function memberName(mid) { return R.members.find((m) => m.mid === mid)?.name || 'Someone'; }
