// "Sign in with Google" for a personal YouTube feed, liked videos, playlists and subscriptions.
//
// How it works (and why it is safe):
//  * Google Identity Services issues a short-lived (1 h) read-only access token straight to this browser tab.
//    No client secret, no refresh token and no password ever touches our server, and nothing is stored there.
//  * The token only carries the `youtube.readonly` + profile scopes: this app can read, never change, your account.
//  * The token lives in sessionStorage (gone when the tab closes); only your name/avatar are remembered.
//  * The site owner sets one public OAuth client id (GOOGLE_CLIENT_ID on the server, or <meta name="google-client-id">).
//
// What YouTube does NOT expose to any third-party app: the personalised "Home" recommendations, watch history and
// Watch later. The signed-in feed is therefore built from your subscriptions, which is the part that is yours.
import { emitter, store, thumbFor } from './util.js';
import { api, ApiFail } from './api.js';

const GIS_SRC = 'https://accounts.google.com/gsi/client';
const YT = 'https://www.googleapis.com/youtube/v3';
const SCOPE = 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email';
const TOKEN_KEY = 'ytp.auth.token';
const USER_KEY = 'ytp.auth.user';

const bus = emitter();
export const onAuth = bus.on;

export class AuthFail extends Error {
  constructor(code, message) { super(message); this.name = 'AuthFail'; this.code = code; }
}

/** Public state. `user` stays after the token expires (so the UI can say "reconnect" instead of "signed out"). */
export const A = { user: null, token: null, exp: 0, expired: false, cfgId: '' };

// ------------------------------------------------------------------ storage --
function readJSON(storage, key) {
  try { return JSON.parse(storage.getItem(key) || 'null'); } catch { return null; }
}
function loadSaved() {
  const user = readJSON(localStorage, USER_KEY);
  const tok = readJSON(sessionStorage, TOKEN_KEY);
  if (user && user.name !== undefined) A.user = user;
  if (A.user && tok && tok.token && tok.exp > Date.now() + 30000) { A.token = tok.token; A.exp = tok.exp; }
  else if (A.user) A.expired = true;
}
loadSaved();

export const signedIn = () => !!A.user;
export const tokenValid = () => !!A.token && Date.now() < A.exp - 30000;
export const needsReconnect = () => !!A.user && !tokenValid();

// ------------------------------------------------------------------ client id --
export function clientId() {
  return (store.get('ytp.gclient') || document.querySelector('meta[name="google-client-id"]')?.content || A.cfgId || '').trim();
}
export const setClientId = (id) => { store.set('ytp.gclient', String(id || '').trim()); bus.emit('config'); };

let cfgPromise = null;
/** Ask the backend whether the site owner configured sign-in. Never blocks or throws. */
export function loadConfig() {
  if (!cfgPromise) {
    cfgPromise = api('/api/auth/config', {}, { wait: false, timeout: 8000 })
      .then((c) => { if (c?.google_client_id) { A.cfgId = c.google_client_id; bus.emit('config'); } return c; })
      .catch(() => { cfgPromise = null; return null; });
  }
  return cfgPromise;
}
export const available = () => !!clientId();

// ---------------------------------------------------------------------- GIS --
let gisPromise = null;
function loadGIS() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (!gisPromise) {
    gisPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = GIS_SRC;
      s.async = true;
      s.onload = () => (window.google?.accounts?.oauth2 ? resolve() : reject(new AuthFail('gis', 'Google sign-in did not load.')));
      s.onerror = () => reject(new AuthFail('gis', 'Could not reach Google. Check your connection or ad-blocker and try again.'));
      document.head.append(s);
    }).catch((e) => { gisPromise = null; throw e; });
  }
  return gisPromise;
}

function requestToken({ prompt = '', hint = '' } = {}) {
  const id = clientId();
  if (!id) return Promise.reject(new AuthFail('not_configured', 'Sign-in is not set up for this site yet.'));
  return loadGIS().then(() => new Promise((resolve, reject) => {
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: id,
      scope: SCOPE,
      prompt,
      hint: hint || undefined,
      callback: (res) => {
        if (res?.error) reject(new AuthFail(res.error, res.error_description || 'Google declined the sign-in.'));
        else resolve(res);
      },
      error_callback: (err) => reject(new AuthFail(err?.type || 'popup', err?.type === 'popup_closed' ? 'Sign-in was cancelled.' : 'Could not open the Google sign-in window. Allow pop-ups for this site and try again.')),
    });
    client.requestAccessToken();
  }));
}

async function fetchProfile(token) {
  const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new AuthFail('profile', 'Signed in, but your profile could not be read.');
  const j = await res.json();
  return { name: j.name || j.email || 'You', email: j.email || '', picture: j.picture || '' };
}

function setToken(res) {
  A.token = res.access_token;
  A.exp = Date.now() + (Number(res.expires_in) || 3600) * 1000;
  A.expired = false;
  try { sessionStorage.setItem(TOKEN_KEY, JSON.stringify({ token: A.token, exp: A.exp })); } catch { /* private mode */ }
}

/** Interactive sign-in (call from a click). Resolves with the user. */
export async function signIn() {
  const hint = A.user?.email || '';
  const res = await requestToken({ prompt: hint ? '' : 'select_account', hint });
  if (!String(res.scope || '').includes('youtube.readonly')) {
    throw new AuthFail('scope', 'Please allow read-only access to your YouTube account, otherwise your feed cannot be shown.');
  }
  setToken(res);
  A.user = await fetchProfile(A.token);
  try { localStorage.setItem(USER_KEY, JSON.stringify(A.user)); } catch { /* ignore */ }
  memoStore.clear();
  bus.emit('change');
  return A.user;
}

export function signOut() {
  const token = A.token;
  try { if (token && window.google?.accounts?.oauth2) window.google.accounts.oauth2.revoke(token, () => {}); } catch { /* best effort */ }
  A.user = null; A.token = null; A.exp = 0; A.expired = false;
  try { localStorage.removeItem(USER_KEY); sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
  memoStore.clear();
  bus.emit('change');
}

function expire() {
  const was = !!A.token || !A.expired;
  A.token = null; A.exp = 0; A.expired = true;
  try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
  if (was) bus.emit('change');          // only on a real transition: views re-render on 'change', so repeating it would loop
}

/** A token for an API call: the current one, or (best effort, no UI) a fresh one. */
async function ensureToken() {
  if (!A.user) throw new AuthFail('signed_out', 'Sign in to see this.');
  if (tokenValid()) return A.token;
  try {
    const res = await Promise.race([
      requestToken({ prompt: 'none', hint: A.user.email }),
      new Promise((_, rej) => setTimeout(() => rej(new AuthFail('timeout', 'timeout')), 4000)),
    ]);
    setToken(res);
    bus.emit('change');
    return A.token;
  } catch {
    expire();
    throw new AuthFail('expired', 'Your Google session ended. Reconnect to continue.');
  }
}

// ------------------------------------------------------------ YouTube Data API --
const memoStore = new Map();           // short-lived in-memory cache so tab switches are instant
function memo(key, ttl, fn) {
  const hit = memoStore.get(key);
  if (hit && hit.exp > Date.now()) return hit.p;
  const p = fn();
  memoStore.set(key, { exp: Date.now() + ttl, p });
  p.catch(() => memoStore.delete(key));
  return p;
}

async function yt(path, params = {}, retried = false) {
  const token = await ensureToken();
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== ''));
  let res;
  try { res = await fetch(`${YT}/${path}?${qs}`, { headers: { Authorization: `Bearer ${token}` } }); }
  catch { throw new AuthFail('network', 'Could not reach YouTube. Check your connection.'); }
  if (res.status === 401 && !retried) { expire(); return yt(path, params, true); }
  if (res.status === 401) throw new AuthFail('expired', 'Your Google session ended. Reconnect to continue.');
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const reason = data?.error?.errors?.[0]?.reason || data?.error?.status || '';
    if (/quota/i.test(reason)) throw new AuthFail('quota', 'YouTube\'s daily limit for this site was reached. It resets every day; please try again later.');
    if (/accessNotConfigured|SERVICE_DISABLED/i.test(reason) || /has not been used|disabled/i.test(data?.error?.message || '')) {
      throw new AuthFail('api_disabled', 'The YouTube Data API is not enabled for this site\'s Google project.');
    }
    if (res.status === 403) throw new AuthFail('forbidden', 'YouTube did not allow that request for this account.');
    throw new AuthFail(`http_${res.status}`, data?.error?.message || `YouTube answered ${res.status}.`);
  }
  return data;
}

export const clearCache = () => memoStore.clear();

const iso = (d) => { const t = Date.parse(d); return Number.isFinite(t) ? Math.floor(t / 1000) : null; };

/** ISO-8601 duration (PT1H2M3S) -> seconds. */
export function isoDuration(s) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(s || '');
  if (!m) return null;
  return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0);
}

const bestThumb = (t, id) => t?.medium?.url || t?.high?.url || t?.default?.url || (id ? thumbFor(id) : '');

function videoFrom(v) {
  const id = v.id;
  const sn = v.snippet || {};
  return {
    kind: 'video', id, title: sn.title || 'Untitled', channel: sn.channelTitle || '', channel_id: sn.channelId || null,
    duration: isoDuration(v.contentDetails?.duration), view_count: v.statistics?.viewCount != null ? +v.statistics.viewCount : null,
    timestamp: iso(sn.publishedAt), thumbnail: thumbFor(id),
    live_status: sn.liveBroadcastContent === 'live' ? 'is_live' : null,
  };
}

/** Everything you subscribe to, as [{id, title, thumbnail}] (alphabetical). */
export function subscriptions() {
  return memo('subs', 5 * 60e3, async () => {
    const out = [];
    let pageToken = '';
    for (let i = 0; i < 12; i++) {                    // up to 600 channels
      const d = await yt('subscriptions', { part: 'snippet', mine: 'true', maxResults: 50, order: 'alphabetical', pageToken });
      for (const it of d.items || []) {
        const sn = it.snippet || {};
        const id = sn.resourceId?.channelId;
        if (id) out.push({ kind: 'channel', id, title: sn.title || 'Channel', thumbnail: bestThumb(sn.thumbnails), description: (sn.description || '').slice(0, 200) });
      }
      pageToken = d.nextPageToken;
      if (!pageToken) break;
    }
    return out;
  });
}

/** Newest uploads from your subscriptions (public channel feeds via our backend: no API quota). */
export function feed() {
  return memo('feed', 5 * 60e3, async () => {
    const subs = await subscriptions();
    if (!subs.length) return { items: [], channels: 0, failed: 0 };
    const ids = subs.slice(0, 240).map((s) => s.id);
    const chunks = [];
    for (let i = 0; i < ids.length; i += 60) chunks.push(ids.slice(i, i + 60));
    const results = [];
    for (let i = 0; i < chunks.length; i += 3) {
      results.push(...await Promise.all(chunks.slice(i, i + 3).map((c) => api('/api/feed', { channels: c.join(','), limit: 300, per: 8 }, { timeout: 60000 }))));
    }
    const seen = new Set();
    const items = results.flatMap((r) => r.items).filter((v) => !seen.has(v.id) && seen.add(v.id));
    items.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    return { items, channels: ids.length, failed: results.reduce((n, r) => n + (r.failed || 0), 0), capped: subs.length > ids.length };
  });
}

/** Videos you liked (newest like first), paged. */
export async function liked(pageToken = '') {
  const d = await yt('videos', { part: 'snippet,contentDetails,statistics', myRating: 'like', maxResults: 50, pageToken });
  return { items: (d.items || []).map(videoFrom), next: d.nextPageToken || null, total: d.pageInfo?.totalResults ?? null };
}

/** Your own playlists. */
export function myPlaylists() {
  return memo('playlists', 5 * 60e3, async () => {
    const out = [];
    let pageToken = '';
    for (let i = 0; i < 6; i++) {
      const d = await yt('playlists', { part: 'snippet,contentDetails,status', mine: 'true', maxResults: 50, pageToken });
      for (const p of d.items || []) {
        out.push({ kind: 'playlist', id: p.id, title: p.snippet?.title || 'Playlist', channel: p.snippet?.channelTitle || '', thumbnail: bestThumb(p.snippet?.thumbnails),
          video_count: p.contentDetails?.itemCount ?? null, privacy: p.status?.privacyStatus || '' });
      }
      pageToken = d.nextPageToken;
      if (!pageToken) break;
    }
    return out;
  });
}

/** All (playable) videos in one of your playlists, including private ones. */
export function playlistVideos(id) {
  return memo(`pl:${id}`, 2 * 60e3, async () => {
    const out = [];
    let pageToken = '';
    for (let i = 0; i < 8; i++) {                     // up to 400 videos
      const d = await yt('playlistItems', { part: 'snippet,contentDetails', playlistId: id, maxResults: 50, pageToken });
      for (const it of d.items || []) {
        const sn = it.snippet || {};
        const vid = it.contentDetails?.videoId || sn.resourceId?.videoId;
        if (!vid || /^(Private|Deleted) video$/.test(sn.title || '')) continue;
        out.push({ kind: 'video', id: vid, title: sn.title || 'Untitled', channel: sn.videoOwnerChannelTitle || '', channel_id: sn.videoOwnerChannelId || null,
          timestamp: iso(it.contentDetails?.videoPublishedAt || sn.publishedAt), thumbnail: thumbFor(vid) });
      }
      pageToken = d.nextPageToken;
      if (!pageToken) break;
    }
    return out;
  });
}

export const friendly = (err) => (err instanceof AuthFail || err instanceof ApiFail ? err.message : 'Something went wrong. Please try again.');
