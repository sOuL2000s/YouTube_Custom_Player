// Bottom player bar + queue drawer.
import { $, h, icon, setIcon, clear, fmtDuration, thumbFor, clamp, hueOf } from './util.js';
import { R, roomActive } from './room.js';
import { S, on, emit, queue, saveSettings } from './state.js';
import {
  togglePlay, playNext, playPrev, seekTo, setVolume, toggleMute, toggleFullscreen, playQueueAt, playCtxAt, openWatchPage, PLAYING, BUFFERING,
} from './player.js';
import { videoRow } from './ui.js';

const q = (s) => $(s);

export function initControls() {
  const bar = q('#bottomBar');
  const seek = q('#seek');
  const vol = q('#vol');

  q('#btnPlay').addEventListener('click', togglePlay);
  q('#btnNext').addEventListener('click', () => playNext());
  q('#btnPrev').addEventListener('click', playPrev);
  q('#btnMute').addEventListener('click', toggleMute);
  q('#btnFull').addEventListener('click', toggleFullscreen);
  q('#btnShuffle').addEventListener('click', () => saveSettings({ shuffle: !S.settings.shuffle }));
  q('#btnLoop').addEventListener('click', () => saveSettings({ loop: { off: 'all', all: 'one', one: 'off' }[S.settings.loop] || 'off' }));
  q('#btnAuto').addEventListener('click', () => saveSettings({ autoplay: !S.settings.autoplay }));
  q('#btnQueue').addEventListener('click', () => toggleQueue());
  q('#btnTheater').addEventListener('click', () => { saveSettings({ theater: !S.settings.theater }); emit('route:soft'); document.querySelector('.watch')?.classList.toggle('theater', S.settings.theater); });
  q('#btnNow').addEventListener('click', openWatchPage);

  vol.addEventListener('input', () => setVolume(+vol.value));
  let dragging = false;
  seek.addEventListener('input', () => { dragging = true; q('#tCur').textContent = fmtDuration((+seek.value / 1000) * (S.ui.dur || 0)); });
  seek.addEventListener('change', () => { seekTo((+seek.value / 1000) * (S.ui.dur || 0)); dragging = false; });

  const paintToggles = () => {
    q('#btnShuffle').classList.toggle('on', S.settings.shuffle);
    q('#btnShuffle').setAttribute('aria-pressed', String(S.settings.shuffle));
    q('#btnAuto').classList.toggle('on', S.settings.autoplay);
    q('#btnAuto').setAttribute('aria-pressed', String(S.settings.autoplay));
    const l = S.settings.loop;
    q('#btnLoop').classList.toggle('on', l !== 'off');
    setIcon(q('#btnLoop'), l === 'one' ? 'repeatOne' : 'repeat', 20);
    q('#btnLoop').title = `Loop: ${l === 'off' ? 'off' : l === 'all' ? 'playlist/queue' : 'current video'}`;
    q('#btnTheater').classList.toggle('on', S.settings.theater);
    const muted = S.settings.muted || S.settings.volume === 0;
    setIcon(q('#btnMute'), muted ? 'mute' : S.settings.volume < 50 ? 'volumeLow' : 'volume', 20);
    vol.value = muted ? 0 : S.settings.volume;
  };
  on('settings', paintToggles);
  paintToggles();

  on('tick', ({ state, time, dur, live }) => {
    const playing = state === PLAYING || state === BUFFERING;
    setIcon(q('#btnPlay'), playing ? 'pause' : 'play', 24);
    q('#btnPlay').setAttribute('aria-label', playing ? 'Pause' : 'Play');
    if (!dragging) {
      seek.value = dur > 0 && !live ? Math.round((time / dur) * 1000) : 0;
      q('#tCur').textContent = fmtDuration(time);
      seek.style.setProperty('--p', `${seek.value / 10}%`);
    }
    q('#tDur').textContent = live ? 'LIVE' : fmtDuration(dur);
    seek.disabled = live;
    bar.classList.toggle('is-playing', playing);
  });

  const paintNow = () => {
    const c = S.current;
    bar.classList.toggle('idle', !c?.id && !S.native);
    q('#nowTitle').textContent = c?.title || (c?.id ? 'Loading…' : 'Nothing playing');
    q('#nowSub').textContent = c?.channel || '';
    const img = q('#nowThumb');
    if (c?.id) { img.src = c.thumbnail || thumbFor(c.id); img.hidden = false; } else img.hidden = true;
    document.title = c?.title ? `${c.title} – Couchside` : 'Couchside';
  };
  on('current', paintNow);
  paintNow();

  // ---- queue drawer
  const drawer = q('#queueDrawer');
  q('#queueClose').addEventListener('click', () => toggleQueue(false));
  q('#queueClear').addEventListener('click', () => queue.clear());
  on('queue', () => { paintQueueBadge(); if (!drawer.hidden) paintQueue(); });
  on('room:members', () => { if (!drawer.hidden && roomActive()) paintQueue(); });   // somebody renamed or left
  on('ctx', () => { if (!drawer.hidden) paintQueue(); });
  on('ui:openQueue', () => toggleQueue(true));
  on('ui:drawer', (name) => { if (name !== 'queue' && !drawer.hidden) toggleQueue(false); });
  paintQueueBadge();
}

function paintQueueBadge() {
  const b = $('#queueBadge');
  b.textContent = S.queue.length;
  b.hidden = !S.queue.length;
}

export function toggleQueue(force) {
  const d = $('#queueDrawer');
  const open = force ?? d.hidden;
  if (open) emit('ui:drawer', 'queue');              // the room panel and the queue share the right-hand side
  d.hidden = !open;
  $('#btnQueue').setAttribute('aria-expanded', String(open));
  if (open) paintQueue();
}

/** "Added by Sam" under a queued video, in a room only. The name follows renames; people who left keep their last name. */
function addedBy(it) {
  if (!roomActive() || (!it.by && !it.by_mid)) return null;
  const m = it.by_mid ? R.members.find((x) => x.mid === it.by_mid) : null;
  const me = !!it.by_mid && it.by_mid === R.mid;
  const name = me ? 'you' : (m?.name || it.by || 'a guest');
  const hue = m ? m.hue : hueOf(name);
  return h('div', { class: 'row-sub queued-by', title: `Added to the queue by ${name}` },
    h('span', { class: 'by-dot', style: `background:hsl(${hue} 60% 55%)` }), 'Added by ', h('strong', null, name));
}

function paintQueue() {
  const body = $('#queueBody');
  clear(body);
  if (!S.queue.length) {
    body.append(h('p', { class: 'muted pad' }, 'The queue is empty. Use "Add to queue" on any video. Queued videos play before the rest of the playlist.'));
  } else {
    let dragFrom = null;
    const list = h('div', { class: 'rows' });
    S.queue.forEach((it, i) => {
      const row = videoRow(it, {
        compact: true,
        actions: h('div', { class: 'row-btns' },
          h('button', { class: 'icon-btn', 'aria-label': 'Play now', title: 'Play now', onClick: () => playQueueAt(i) }, icon('play', 18)),
          h('button', { class: 'icon-btn', 'aria-label': 'Move up', title: 'Move up', disabled: i === 0, onClick: () => queue.move(i, i - 1) }, icon('arrowUp', 18)),
          h('button', { class: 'icon-btn', 'aria-label': 'Move down', title: 'Move down', disabled: i === S.queue.length - 1, onClick: () => queue.move(i, i + 1) }, icon('arrowDown', 18)),
          h('button', { class: 'icon-btn', 'aria-label': 'Remove', title: 'Remove', onClick: () => queue.removeAt(i) }, icon('x', 18))),
      });
      const who = addedBy(it);
      if (who) row.querySelector('.row-text')?.append(who);
      row.draggable = true;
      row.addEventListener('dragstart', (e) => { dragFrom = i; e.dataTransfer.effectAllowed = 'move'; row.classList.add('dragging'); });
      row.addEventListener('dragend', () => row.classList.remove('dragging'));
      row.addEventListener('dragover', (e) => { e.preventDefault(); row.classList.add('drag-over'); });
      row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
      row.addEventListener('drop', (e) => { e.preventDefault(); row.classList.remove('drag-over'); if (dragFrom != null && dragFrom !== i) queue.move(dragFrom, i); dragFrom = null; });
      list.append(row);
    });
    body.append(list);
  }
  const c = S.ctx;
  if (c && c.items.length) {
    body.append(h('h3', { class: 'drawer-sub' }, `From "${c.title}"`),
      h('div', { class: 'rows' }, c.items.slice(Math.max(0, c.index), Math.max(0, c.index) + 30).map((it, k) => {
        const i = Math.max(0, c.index) + k;
        return videoRow(it, { compact: true, active: i === c.index, actions: h('button', { class: 'icon-btn', 'aria-label': 'Play', onClick: () => playCtxAt(i) }, icon('play', 18)) });
      })));
  }
}
