// Signed-in pages: your subscriptions feed, liked videos, playlists and subscriptions list.
import { $, h, icon, clear, fmtCount } from './util.js';
import { S, normItem } from './state.js';
import { navigate, route, silentReplace } from './router.js';
import { href, routes } from './parse.js';
import { toast } from './toast.js';
import { videoCard, videoRow, channelRow, chip, skeletonGrid, skeletonRows, emptyState, errorBox, sentinel } from './ui.js';
import { startPlaylist, enqueue } from './player.js';
import * as auth from './auth.js';
import { startSignIn } from './accountui.js';

const view = () => $('#view');
const mount = (...nodes) => { const v = view(); clear(v); v.append(...nodes); return v; };

// ----------------------------------------------------------- the sign-in gate --
function gate(what) {
  if (auth.signedIn() && auth.tokenValid()) return null;
  const reconnect = auth.needsReconnect();
  return h('div', { class: 'empty-state gate' },
    icon('user', 56),
    h('h2', null, reconnect ? 'Reconnect your Google account' : `Sign in to see ${what}`),
    h('p', null, reconnect
      ? 'For your safety the connection to Google lasts one hour. One click and you are back.'
      : 'Sign in with Google to bring your own YouTube into Tube: your subscriptions feed, liked videos and playlists. Tube only gets read-only access and never changes anything in your account.'),
    h('button', { class: 'btn btn-primary btn-lg', onClick: () => startSignIn() }, icon('user', 18), reconnect ? 'Reconnect' : 'Sign in with Google'),
    !reconnect && h('p', { class: 'small muted' }, 'You can still use everything else without signing in.'));
}

const failBox = (err, retry) => {
  if (err?.code === 'expired' || err?.code === 'signed_out') return gate('this');
  return errorBox({ message: auth.friendly(err), retryable: true }, { retry });
};

/** Client-side paging for lists that are already in memory (infinite scroll, no layout jumps). */
function pageInMemory(container, items, render, size = 24) {
  let shown = 0;
  const sent = sentinel(() => more());
  container.after(sent);
  function more() {
    items.slice(shown, shown + size).forEach((i) => container.append(render(i)));
    shown += size;
    if (shown >= items.length) sent.stop();
  }
  more();
  return () => sent.stop();
}

const tabsBar = (current) => h('div', { class: 'tabs', role: 'tablist' },
  [['liked', 'Liked videos'], ['playlists', 'Playlists'], ['subscriptions', 'Subscriptions']].map(([k, l]) =>
    h('a', { class: `tab${k === current ? ' active' : ''}`, role: 'tab', 'aria-selected': String(k === current), href: href(routes.library(k)) }, l)));

const youHeader = (title, ...actions) => h('div', { class: 'page-head' },
  h('div', { class: 'you' },
    auth.A.user?.picture && h('img', { class: 'you-avatar', src: auth.A.user.picture, alt: '', referrerpolicy: 'no-referrer' }),
    h('div', null, h('h1', null, title), auth.A.user && h('div', { class: 'muted small' }, auth.A.user.name))),
  h('div', { class: 'page-actions' }, ...actions));

// ------------------------------------------------------------------- FEED --
export function renderFeed() {
  let dead = false, cleanup = null;
  const body = h('div');
  const refreshBtn = h('button', { class: 'btn', onClick: () => { auth.clearCache(); load(); } }, icon('refresh', 18), 'Refresh');
  mount(youHeader('Subscriptions', refreshBtn), body);

  async function load() {
    cleanup?.(); cleanup = null;
    const g = gate('your subscriptions');
    if (g) { body.replaceChildren(g); return; }
    body.replaceChildren(skeletonGrid(8));
    try {
      const r = await auth.feed();
      if (dead) return;
      if (!r.channels) { body.replaceChildren(emptyState('users', 'No subscriptions yet', 'Subscribe to channels on YouTube and their newest videos will show up here.')); return; }
      const grid = h('div', { class: 'grid' });
      body.replaceChildren(
        r.failed > r.channels / 2 ? h('p', { class: 'muted small' }, 'Some channels could not be loaded right now. Refresh in a moment.') : '',
        grid);
      if (!r.items.length) { body.replaceChildren(emptyState('film', 'Nothing new', 'Your channels have not published anything we could load.')); return; }
      cleanup = pageInMemory(grid, r.items, (i) => videoCard(normItem(i)));
    } catch (err) {
      if (!dead) body.replaceChildren(failBox(err, load));
    }
  }
  load();
  const off = auth.onAuth('change', () => { if (!dead) load(); });
  return () => { dead = true; cleanup?.(); off?.(); };
}

/** A few cards for the home page ("From your subscriptions"). Fills itself in; shows nothing when not signed in. */
export function feedPreview() {
  const box = h('div');
  if (!auth.signedIn() || !auth.tokenValid()) return box;
  box.append(h('div', { class: 'section-head' }, h('h2', { class: 'section-title' }, 'From your subscriptions'),
    h('a', { class: 'btn', href: href(routes.feed()) }, 'See all')));
  const grid = skeletonGrid(4);
  box.append(grid);
  auth.feed().then((r) => {
    if (!r.items.length) { box.replaceChildren(); return; }
    grid.removeAttribute('aria-busy');
    grid.replaceChildren(...r.items.slice(0, 4).map((i) => videoCard(normItem(i))));
  }).catch(() => box.replaceChildren());
  return box;
}

// ---------------------------------------------------------------- LIBRARY --
export function renderLibrary({ segs }) {
  const tab = ['liked', 'playlists', 'subscriptions', 'playlist'].includes(segs[1]) ? segs[1] : 'liked';
  if (tab === 'playlist' && segs[2]) return renderPlaylist(segs[2]);
  let dead = false, cleanup = null;
  const body = h('div');
  mount(youHeader('Your library'), tabsBar(tab), body);
  if (segs[1] !== tab) silentReplace(routes.library(tab));

  const off = auth.onAuth('change', () => { if (!dead) navigate(route().path); });   // subscribe first: the gate must refresh after sign-in
  const g = gate('your library');
  if (g) { body.append(g); return () => { dead = true; off?.(); }; }

  const loaders = {
    async liked() {
      const rows = h('div', { class: 'rows' });
      const status = h('div', { class: 'list-status' });
      const all = [];
      let next = '', done = false, busy = false, failed = false;
      const playAll = h('button', { class: 'btn btn-primary', onClick: () => startPlaylist({ id: 'LL', title: 'Liked videos', channel: auth.A.user?.name, items: all, has_more: false, count: all.length }) }, icon('play', 18), 'Play all');
      const addAll = h('button', { class: 'btn', onClick: () => enqueue(all) }, icon('queueAdd', 18), 'Add to queue');
      const bar = h('div', { class: 'page-actions bar-actions' }, playAll, addAll);
      bar.hidden = true;
      body.append(bar, rows, status);
      const sent = sentinel(() => more());
      status.after(sent);
      async function more() {
        if (busy || done || dead || failed) return;     // after an error wait for the Retry button, never hammer the API
        busy = true;
        status.replaceChildren(skeletonRows(3));
        try {
          const r = await auth.liked(next);
          if (dead) return;
          const fresh = r.items.filter((v) => !all.some((a) => a.id === v.id));
          all.push(...fresh);
          fresh.forEach((v) => rows.append(videoRow(normItem(v))));
          next = r.next;
          done = !next;
          status.replaceChildren();
          bar.hidden = !all.length;
          if (!all.length) status.replaceChildren(emptyState('bookmark', 'No liked videos', 'Videos you like on YouTube will appear here.'));
          if (done) sent.stop();
        } catch (err) {
          failed = true;
          if (!dead) status.replaceChildren(failBox(err, () => { failed = false; busy = false; more(); }));
        } finally { busy = false; }
      }
      more();
      return () => { sent.stop(); };
    },

    async playlists() {
      body.append(skeletonGrid(6));
      try {
        const list = await auth.myPlaylists();
        if (dead) return;
        body.replaceChildren();
        if (!list.length) { body.append(emptyState('playlist', 'No playlists', 'Playlists you create on YouTube will appear here.')); return; }
        body.append(h('div', { class: 'grid' }, list.map(playlistCard)));
      } catch (err) { if (!dead) body.replaceChildren(failBox(err, () => navigate(route().path))); }
    },

    async subscriptions() {
      body.append(skeletonRows(6));
      try {
        const subs = await auth.subscriptions();
        if (dead) return;
        body.replaceChildren();
        if (!subs.length) { body.append(emptyState('users', 'No subscriptions', 'Channels you subscribe to on YouTube will appear here.')); return; }
        body.append(h('p', { class: 'muted small' }, `${subs.length} channel${subs.length === 1 ? '' : 's'}`));
        const rows = h('div', { class: 'rows' });
        body.append(rows);
        cleanup = pageInMemory(rows, subs, (s) => channelRow(s), 30);
      } catch (err) { if (!dead) body.replaceChildren(failBox(err, () => navigate(route().path))); }
    },
  };

  Promise.resolve(loaders[tab]()).then((c) => { if (typeof c === 'function') cleanup = c; });
  return () => { dead = true; cleanup?.(); off?.(); };
}

function playlistCard(p) {
  const to = href(routes.library('playlist', p.id));
  return h('article', { class: 'card card-playlist' },
    h('a', { class: 'card-thumb', href: to }, h('div', { class: 'thumb' },
      p.thumbnail && h('img', { src: p.thumbnail, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }),
      h('span', { class: 'badge' }, icon('playlist', 14), p.video_count != null ? ` ${fmtCount(p.video_count)}` : ''))),
    h('div', { class: 'card-body' }, h('div', { class: 'card-text' },
      h('a', { class: 'card-title', href: to }, p.title),
      h('div', { class: 'card-sub' }, [p.video_count != null ? `${p.video_count} video${p.video_count === 1 ? '' : 's'}` : null, p.privacy && p.privacy !== 'public' ? p.privacy[0].toUpperCase() + p.privacy.slice(1) : null].filter(Boolean).join(' • ')))));
}

function renderPlaylist(id) {
  let dead = false;
  const body = h('div');
  const back = h('a', { class: 'btn', href: href(routes.library('playlists')) }, icon('chevronLeft', 18), 'Playlists');
  mount(youHeader('Playlist', back), body);
  const off = auth.onAuth('change', () => { if (!dead) navigate(route().path); });
  const g = gate('this playlist');
  if (g) { body.append(g); return () => { dead = true; off?.(); }; }
  body.append(skeletonRows(6));
  Promise.all([auth.playlistVideos(id), auth.myPlaylists().catch(() => [])]).then(([items, lists]) => {
    if (dead) return;
    const meta = lists.find((l) => l.id === id);
    const title = meta?.title || 'Playlist';
    $('#view h1').textContent = title;
    document.title = `${title} – Couchside`;
    body.replaceChildren();
    if (!items.length) { body.append(emptyState('playlist', 'This playlist is empty', 'There are no playable videos in it.')); return; }
    const data = { id, title, channel: auth.A.user?.name, items, has_more: false, count: items.length };
    body.append(h('div', { class: 'page-actions bar-actions' },
      h('button', { class: 'btn btn-primary', onClick: () => startPlaylist(data) }, icon('play', 18), 'Play all'),
      h('button', { class: 'btn', onClick: () => startPlaylist(data, { shuffle: true }) }, icon('shuffle', 18), 'Shuffle'),
      h('button', { class: 'btn', onClick: () => enqueue(items) }, icon('queueAdd', 18), 'Add to queue')));
    const rows = h('div', { class: 'rows' });
    body.append(rows);
    items.forEach((v, i) => rows.append(videoRow(normItem(v), { index: i + 1 })));
  }).catch((err) => { if (!dead) body.replaceChildren(failBox(err, () => navigate(route().path))); });
  return () => { dead = true; off?.(); };
}
