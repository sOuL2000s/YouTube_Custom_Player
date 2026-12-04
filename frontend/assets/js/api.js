// Backend client. Handles: finding the backend (local / Render), cold-start "waking up" waits,
// timeouts, retries, friendly errors - and metadata fallbacks that don't need the backend at all.
import { emitter, sleep, store } from './util.js';

// Where the deployed backend lives (Render). Override with <meta name="api-base">, ?api=https://... or localStorage ytp.api.
const RENDER_BACKEND = 'https://couchside-watch-party-api.onrender.com';

const bus = emitter();
export const onBackend = (fn) => bus.on('state', fn);

export const backend = { base: null, live: false, phase: 'idle', startedAt: 0 };

export class ApiFail extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'ApiFail';
    this.code = code;
    Object.assign(this, extra);
  }
}

function candidates() {
  const qp = new URLSearchParams(location.search).get('api');
  if (qp) store.set('ytp.api', qp);
  const override = (qp || store.get('ytp.api') || document.querySelector('meta[name="api-base"]')?.content || '').replace(/\/$/, '');
  const isLocal = ['localhost', '127.0.0.1', '[::1]', ''].includes(location.hostname);
  const out = [];
  if (override) out.push(override);
  if (isLocal) {
    if (location.protocol.startsWith('http')) out.push(location.origin);
    out.push('http://localhost:8000', 'http://127.0.0.1:8000');
  } else {
    out.push(RENDER_BACKEND);
    if (location.protocol.startsWith('http')) out.push(location.origin);
  }
  return [...new Set(out)];
}

async function ping(base, timeout) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(`${base}/api/ping`, { signal: ctrl.signal, cache: 'no-store' });
    if (!res.ok) return false;
    const data = await res.json();             // a static host's index.html fallback is not JSON
    return !!data && data.status === 'ok';
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function pingAny(timeout) {
  try {
    return await Promise.any(candidates().map(async (base) => {
      if (await ping(base, timeout)) return base;
      throw new Error('down');
    }));
  } catch {
    return null;
  }
}

function setPhase(phase, extra = {}) {
  backend.phase = phase;
  bus.emit('state', { phase, base: backend.base, ...extra });
}

let waiting = null;

/** Resolves true once a backend answers /api/ping (waking a sleeping Render instance if needed). */
export function ensureBackend() {
  if (backend.live) return Promise.resolve(true);
  if (!waiting) {
    waiting = wakeLoop().finally(() => { waiting = null; });
  }
  return waiting;
}

async function wakeLoop() {
  backend.startedAt = Date.now();
  setPhase('checking', { elapsed: 0 });
  const limit = 4 * 60 * 1000;
  for (let attempt = 0; Date.now() - backend.startedAt < limit; attempt++) {
    const base = await pingAny(attempt === 0 ? 3000 : 6000);
    if (base) {
      backend.base = base;
      backend.live = true;
      setPhase('live');
      return true;
    }
    setPhase('waking', { attempt: attempt + 1, elapsed: Math.floor((Date.now() - backend.startedAt) / 1000) });
    await sleep(1500);
  }
  setPhase('failed');
  return false;
}

/** GET a JSON endpoint. Pass {wait:false} for optional calls that must not block on a cold start. */
export async function api(path, params = {}, opts = {}) {
  const { timeout = 30000, signal, wait = true, retry = true } = opts;
  if (!backend.live) {
    if (!wait) throw new ApiFail('offline', 'Server is not ready yet.', { retryable: true });
    const ok = await ensureBackend();
    if (!ok) throw new ApiFail('offline', 'The server could not be reached.', { retryable: true });
  }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') qs.set(k, String(v));
  const qstr = qs.toString();
  const url = `${backend.base}${path}${qstr ? `?${qstr}` : ''}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort('timeout'), timeout);
  const onAbort = () => ctrl.abort('cancelled');
  signal?.addEventListener('abort', onAbort);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* proxy error pages are HTML */ }
    if (!res.ok) {
      if ([502, 503, 504].includes(res.status) && data === null) {      // instance asleep / restarting
        backend.live = false;
        if (retry) return api(path, params, { ...opts, retry: false });
      }
      throw new ApiFail(data?.code || `http_${res.status}`, data?.error || `Request failed (${res.status}).`,
        { status: res.status, hint: data?.hint, retryable: res.status >= 500 });
    }
    return data;
  } catch (err) {
    if (err instanceof ApiFail) throw err;
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (err === 'timeout' || ctrl.signal.reason === 'timeout') {
      throw new ApiFail('timeout', 'YouTube took too long to answer. Please try again.', { retryable: true });
    }
    backend.live = false;                                              // network failure
    if (retry) return api(path, params, { ...opts, retry: false });
    throw new ApiFail('network', 'Could not reach the server. Check your connection.', { retryable: true });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

// ------------------------------------------------ metadata (never blocking) --
const metaCache = new Map();
const fullCache = new Map();

async function oembedDirect(id) {
  try {
    const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`);
    if (!res.ok) return res.status === 401 || res.status === 403 ? { embeddable: false } : null;
    const j = await res.json();
    return { title: j.title, channel: j.author_name, embeddable: true };
  } catch {
    return null;
  }
}

/** Title + channel for a video id: backend (lite) -> YouTube oEmbed straight from the browser. */
export function getMeta(id) {
  if (!metaCache.has(id)) {
    metaCache.set(id, (async () => {
      try {
        const data = await api('/api/video', { id, lite: 1 }, { wait: false, timeout: 9000 });
        if (data?.title) return data;
      } catch { /* fall through */ }
      const direct = await oembedDirect(id);
      return direct && direct.title ? { id, ...direct } : null;
    })().then((m) => { if (!m) metaCache.delete(id); return m; }));
  }
  return metaCache.get(id);
}

/** Full metadata (description, chapters, counts ...). Falls back to the lite record. */
export function getFullInfo(id, { signal } = {}) {
  if (fullCache.has(id)) return fullCache.get(id);
  const p = api('/api/video', { id }, { timeout: 60000, signal, wait: false })
    .catch(async (err) => {
      if (err?.name === 'AbortError') throw err;
      const lite = await getMeta(id);
      if (lite) return { ...lite, source: lite.source || 'oembed', warning: err.code };
      throw err;
    });
  fullCache.set(id, p);
  p.catch(() => fullCache.delete(id));
  return p;
}
