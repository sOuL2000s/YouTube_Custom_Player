// App entry: wires router, views, player shell, sidebar, theme and keyboard shortcuts.
import { $, $$, h, icon, setIcon, clear, debounce } from './util.js';
import { S, on, emit, loadPersisted, saveSettings } from './state.js';
import { onRoute, startRouter, importLocationPath } from './router.js';
import { ensureBackend } from './api.js';
import { VIEWS } from './views.js';
import { initPlayer, syncShell, togglePlay, seekBy, setVolume, toggleMute, toggleFullscreen, playNext, playPrev, getYT, isReady, playItem, togglePip, openWatchPage } from './player.js';
import { initControls, toggleQueue } from './controls.js';
import { initSearch, focusSearch, setSearchText } from './search.js';
import { initWakeup } from './wakeup.js';
import { initMini } from './mini.js';
import { initAccount } from './accountui.js';
import { initRoomUI, openRoomDialog, closeDrawer as closeRoomDrawer } from './roomui.js';
import { initCallUI, callKey } from './callui.js';
import { closeMenu } from './ui.js';

let cleanup = null;
let renderSeq = 0;

// ------------------------------------------------------------------ theme --
function applyTheme() {
  const t = S.settings.theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = t;
  setIcon($('#btnTheme'), t === 'dark' ? 'sun' : 'moon', 20);
  $('#btnTheme').setAttribute('aria-label', t === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', t === 'dark' ? '#0f0f0f' : '#ffffff');
}

function applySidebar() {
  document.body.classList.toggle('sidebar-collapsed', !S.settings.sidebar);
}

// ----------------------------------------------------------------- routes --
function renderRoute(r) {
  closeMenu();
  cleanup?.();
  cleanup = null;
  S.ui.route = r.name;
  if (r.name === 'watch') S.ui.pip = false;          // opening a watch page always shows the full player
  document.body.dataset.route = r.name;
  const seq = ++renderSeq;
  const fn = VIEWS[r.name] || VIEWS.home;
  try {
    const out = fn(r);
    if (seq === renderSeq) cleanup = typeof out === 'function' ? out : null;
    else if (typeof out === 'function') out();
  } catch (err) {
    console.error(err);
    clear($('#view'));
    $('#view').append(h('div', { class: 'error-box' }, icon('alert', 40), h('h3', null, 'Something broke on this page'), h('p', null, String(err.message || err)), h('button', { class: 'btn btn-primary', onClick: () => location.reload() }, 'Reload')));
  }
  if (r.name !== 'results') setSearchText('');
  else setSearchText(r.params.q || '');
  if (r.name !== 'watch' && r.name !== 'channel') document.title = ({ home: 'Couchside – watch, talk and sketch together', results: `${r.params.q || ''} – Couchside`, history: 'History – Couchside', saved: 'Saved – Couchside', feed: 'Subscriptions – Couchside', library: 'Library – Couchside', playlist: 'Playlist – Couchside', room: 'Join the room – Couchside' })[r.name] || 'Couchside';
  $$('.nav-item').forEach((a) => a.classList.toggle('active', a.dataset.route === r.name));
  window.scrollTo(0, 0);
  requestAnimationFrame(syncShell);
}

// ------------------------------------------------------------------- init --
function init() {
  loadPersisted();
  $$('[data-icon]').forEach((el) => el.prepend(icon(el.dataset.icon, +el.dataset.size || 20)));
  applyTheme();
  applySidebar();

  initWakeup();
  initSearch();
  initPlayer();
  initControls();
  initMini();
  initRoomUI();
  initCallUI();
  initAccount();

  $('#btnTheme').addEventListener('click', () => { saveSettings({ theme: S.settings.theme === 'dark' ? 'light' : 'dark' }); applyTheme(); });
  $('#btnMenu').addEventListener('click', () => {
    if (window.matchMedia('(max-width: 1000px)').matches) document.body.classList.toggle('sidebar-open');
    else { saveSettings({ sidebar: !S.settings.sidebar }); applySidebar(); }
  });
  $('#scrim').addEventListener('click', () => document.body.classList.remove('sidebar-open'));
  $$('.nav-item').forEach((a) => a.addEventListener('click', () => document.body.classList.remove('sidebar-open')));
  $('#navQueue').addEventListener('click', (e) => { e.preventDefault(); toggleQueue(true); });
  $('#btnHelp').addEventListener('click', showHelp);
  $('#btnSearchM').addEventListener('click', () => { document.body.classList.toggle('search-open'); focusSearch(); });

  // mini player controls (dragging / click-to-expand lives in mini.js)
  $('#miniClose').addEventListener('click', () => {
    if (S.ui.route === 'watch') togglePip(false);                         // popped out of the watch page: just put it back
    else { saveSettings({ miniHidden: true }); syncShell(); }
  });
  $('#miniOpen').addEventListener('click', openWatchPage);
  $('#miniPlay').addEventListener('click', togglePlay);
  $('#btnRoom').addEventListener('click', () => openRoomDialog());
  on('tick', ({ state }) => setIcon($('#miniPlay'), state === 1 || state === 3 ? 'pause' : 'play', 20));
  on('current', () => { if (S.settings.miniHidden) saveSettings({ miniHidden: false }); syncShell(); });
  on('pip', () => { requestAnimationFrame(syncShell); });

  // keep the persistent player glued to the page
  const resync = debounce(syncShell, 0);
  window.addEventListener('resize', resync);
  window.addEventListener('scroll', () => { if (S.ui.route === 'watch') syncShell(); }, { passive: true });
  document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) syncShell(); });
  new ResizeObserver(resync).observe(document.body);
  on('route:soft', () => requestAnimationFrame(syncShell));
  setInterval(() => { if (S.ui.route === 'watch') syncShell(); }, 600);          // cheap safety net for late layout shifts

  window.addEventListener('keydown', onKey);
  window.addEventListener('offline', () => import('./toast.js').then((m) => m.toast('You are offline')));

  onRoute((r) => renderRoute(r));
  importLocationPath();
  startRouter();
  ensureBackend();                                   // start waking the server immediately; also hides the lag later
  window.__app = { S, playItem, getYT, isReady };    // handy for debugging / tests
}

// -------------------------------------------------------------- shortcuts --
function typing(e) {
  const t = e.target;
  return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && t.type !== 'range' && t.type !== 'checkbox');
}

function onKey(e) {
  if (document.body.classList.contains('board-open')) return;     // the whiteboard has its own keys
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Escape') { closeHelp(); toggleQueue(false); closeRoomDrawer(); document.body.classList.remove('sidebar-open', 'search-open'); return; }
  if (typing(e)) return;
  const k = e.key.toLowerCase();                     // 'N' (Shift+N) must find the 'n' binding
  if (e.shiftKey && /^[a-z]$/.test(k) && k !== 'n' && k !== 'p') return;
  const hasVid = !!S.current?.id || !!S.native;
  const acts = {
    '/': () => focusSearch(),
    '?': showHelp,
    k: () => hasVid && togglePlay(),
    ' ': () => hasVid && togglePlay(),
    j: () => seekBy(-10), l: () => seekBy(10),
    arrowleft: () => seekBy(-5), arrowright: () => seekBy(5),
    arrowup: () => setVolume((S.settings.muted ? 0 : S.settings.volume) + 5),
    arrowdown: () => setVolume((S.settings.muted ? 0 : S.settings.volume) - 5),
    m: toggleMute, f: toggleFullscreen,
    i: () => togglePip(),
    n: () => e.shiftKey && playNext(), p: () => e.shiftKey && playPrev(),
    t: () => { saveSettings({ theater: !S.settings.theater }); document.querySelector('.watch')?.classList.toggle('theater', S.settings.theater); emit('route:soft'); },
    q: () => toggleQueue(),
    s: () => saveSettings({ shuffle: !S.settings.shuffle }),
    r: () => saveSettings({ loop: { off: 'all', all: 'one', one: 'off' }[S.settings.loop] || 'off' }),
    w: () => openRoomDialog(),
    v: () => callKey('v'), c: () => callKey('c'), b: () => callKey('b'),
    '<': () => stepRate(-1), '>': () => stepRate(1),
  };
  const fn = acts[k];
  if (fn) {
    if (k === ' ' && e.target.closest?.('button, a, summary, select')) return;   // let Space press the focused control
    e.preventDefault();
    fn();
  } else if (/^[0-9]$/.test(e.key) && hasVid && isReady()) {
    try { const yt = getYT(); yt.seekTo((yt.getDuration() || 0) * (+e.key / 10), true); } catch { /* ignore */ }
  }
}

function stepRate(dir) {
  const rates = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  const i = rates.findIndex((r) => r >= S.settings.rate - 0.001);
  const next = rates[Math.max(0, Math.min(rates.length - 1, (i < 0 ? 3 : i) + dir))];
  import('./player.js').then((m) => m.setRate(next));
  import('./toast.js').then((m) => m.toast(`Speed ${next}×`, { timeout: 1200 }));
}

// ------------------------------------------------------------------- help --
const KEYS = [
  ['/', 'Focus search'], ['k / Space', 'Play / pause'], ['j / l', 'Back / forward 10 s'], ['← / →', 'Back / forward 5 s'],
  ['↑ / ↓', 'Volume'], ['m', 'Mute'], ['f', 'Fullscreen'], ['i', 'Miniplayer on / off'], ['t', 'Theater mode'], ['0–9', 'Jump to 0–90 %'],
  ['Shift+N / Shift+P', 'Next / previous'], ['q', 'Queue'], ['s', 'Shuffle'], ['r', 'Cycle loop'], ['< / >', 'Playback speed'], ['w', 'Watch together room'], ['v', 'Microphone on / off (in a room)'], ['c', 'Camera on / off (in a room)'], ['b', 'Whiteboard (in a room)'], ['?', 'This help'],
];
function showHelp() {
  const m = $('#modal');
  m.replaceChildren(h('div', { class: 'modal-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Keyboard shortcuts' },
    h('div', { class: 'page-head' }, h('h2', null, 'Keyboard shortcuts'), h('button', { class: 'icon-btn', 'aria-label': 'Close', onClick: closeHelp }, icon('x', 20))),
    h('p', { class: 'muted' }, 'Paste any YouTube video, playlist, mix, channel, Shorts, live or youtu.be link — or just a video ID or @handle — into the search box.'),
    h('dl', { class: 'keys' }, KEYS.flatMap(([k, d]) => [h('dt', null, h('kbd', null, k)), h('dd', null, d)]))));
  m.hidden = false;
  m.onclick = (e) => { if (e.target === m) closeHelp(); };
  m.querySelector('button')?.focus();
}
function closeHelp() { const m = $('#modal'); m.hidden = true; m.replaceChildren(); }

init();
