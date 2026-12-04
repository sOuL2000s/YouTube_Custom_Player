// Page views. Each render(params, ctx) paints into #view and returns an optional cleanup function.
import { $, h, icon, clear, fmtCount, fmtDuration, timeAgo, fmtDate, richText, chaptersFromDescription, copyText, watchUrl, debounce } from './util.js';
import { S, on, emit, queue, normItem, clearHistory, clearSaved, toggleSaved, isSaved, saveSettings } from './state.js';
import { api } from './api.js';
import { navigate, silentReplace } from './router.js';
import { href, routes, parseInput, routeForParsed } from './parse.js';
import { toast } from './toast.js';
import { videoCard, videoRow, channelRow, chip, avatar, skeletonGrid, skeletonRows, emptyState, errorBox, sentinel, metaLine, iconButton } from './ui.js';
import {
  playItem, startPlaylist, openPlaylistContext, startNativePlaylist, loadRelated, enqueue, seekTo,
  setCtx, playCtxAt, loadMoreCtx, openOnYouTube, setRate, availableRates, playQueueAt, togglePip,
} from './player.js';
import { paintPipButtons } from './mini.js';
import { renderRoom, openRoomDialog, roomActive } from './roomui.js';
import { renderFeed, renderLibrary, feedPreview } from './library.js';

const view = () => $('#view');
const ids = (arr) => new Set(arr.map((i) => `${i.kind}:${i.id}`));
const mount = (...nodes) => { const v = view(); clear(v); v.append(...nodes); v.scrollTop = 0; return v; };

/** Generic paged list: loads pages through `fetchPage(page) -> {items, has_more}` and appends with infinite scroll. */
function pagedList({ container, fetchPage, renderItem, empty, skeleton }) {
  let page = 0, done = false, busy = false, dead = false, seen = new Set();
  const status = h('div', { class: 'list-status' });
  const sent = sentinel(() => more());
  container.after(status, sent);
  async function more() {
    if (busy || done || dead) return;
    busy = true;
    status.replaceChildren(skeleton ? skeleton() : '');
    try {
      const r = await fetchPage(++page);
      if (dead) return;
      const fresh = (r.items || []).filter((i) => { const k = `${i.kind}:${i.id}`; if (seen.has(k)) return false; seen.add(k); return true; });
      fresh.forEach((i) => container.append(renderItem(i)));
      done = !r.has_more || (!fresh.length && page > 1);
      status.replaceChildren();
      if (!container.children.length) status.replaceChildren(empty ? empty() : '');
      if (done) sent.stop();
    } catch (err) {
      if (dead) return;
      page--;
      status.replaceChildren(errorBox(err, { retry: () => { busy = false; more(); } }));
    } finally { busy = false; }
    // if the sentinel is still visible after a short page, keep going
    if (!done && !dead) requestAnimationFrame(() => { const r = sent.getBoundingClientRect(); if (r.top < innerHeight + 600) more(); });
  }
  more();
  return () => { dead = true; sent.stop(); };
}

// ---------------------------------------------------------------- HOME --
const TOPICS = [
  ['Trending', 'trending today'], ['Music', 'new music'], ['Live', null, 'live'], ['Gaming', 'gaming'], ['News', 'news today'],
  ['Podcasts', 'podcast full episode'], ['Programming', 'programming tutorial'], ['Science', 'science explained'],
  ['Sports', 'sports highlights'], ['Movies', 'movie trailers'], ['Cooking', 'cooking recipes'], ['Lo-fi', 'lofi hip hop radio'],
];

export function renderHome() {
  let topic = 0, cleanup = null;
  const chips = h('div', { class: 'chips' });
  const body = h('div');
  const paint = () => {
    chips.replaceChildren(...TOPICS.map((t, i) => chip(t[0], { active: i === topic, onClick: () => { topic = i; paint(); } })));
    cleanup?.();
    body.replaceChildren();
    const [, q, type] = TOPICS[topic];
    if (topic === 0) body.append(feedPreview());
    if (topic === 0 && S.history.length) {
      body.append(h('h2', { class: 'section-title' }, 'Continue watching'),
        h('div', { class: 'grid' }, S.history.slice(0, 4).map((i) => videoCard(i, { showAvatar: true, inHistory: false }))),
        h('h2', { class: 'section-title' }, 'Trending'));
    }
    const grid = h('div', { class: 'grid' });
    body.append(grid);
    cleanup = pagedList({
      container: grid, skeleton: () => skeletonGrid(8),
      fetchPage: (page) => api('/api/search', { q: q || 'live now', type: type || 'video', page, size: 24, sort: type === 'live' ? 'popular' : '' }),
      renderItem: (i) => videoCard(normItem(i)),
      empty: () => emptyState('film', 'Nothing here', 'Try another topic or search for something.'),
    });
  };
  paint();
  mount(chips, body);
  return () => cleanup?.();
}

// ------------------------------------------------------------- RESULTS --
const FILTERS = {
  type: [['all', 'All'], ['video', 'Videos'], ['playlist', 'Playlists'], ['channel', 'Channels'], ['live', 'Live'], ['short', 'Shorts']],
  date: [['', 'Any time'], ['hour', 'Last hour'], ['today', 'Today'], ['week', 'This week'], ['month', 'This month'], ['year', 'This year']],
  duration: [['', 'Any length'], ['short', 'Under 4 min'], ['medium', '4–20 min'], ['long', 'Over 20 min']],
  sort: [['', 'Relevance'], ['date', 'Upload date'], ['views', 'View count'], ['rating', 'Rating']],
};

export function renderResults({ params }) {
  const q = (params.q || '').trim();
  if (!q) { navigate('/', { replace: true }); return null; }
  const f = { type: params.type || 'all', date: params.date || '', duration: params.duration || '', sort: params.sort || '' };
  const setF = (k, v) => navigate(href(routes.results(q, { ...f, [k]: v || null, ...(k === 'type' ? {} : {}) })), { replace: true });

  const bar = h('div', { class: 'filters' },
    h('div', { class: 'chips' }, FILTERS.type.map(([v, l]) => chip(l, { active: f.type === v, onClick: () => setF('type', v === 'all' ? '' : v) }))),
    f.type !== 'channel' && f.type !== 'playlist' && h('div', { class: 'filter-selects' },
      ...['date', 'duration', 'sort'].map((k) => h('label', { class: 'select' },
        h('span', { class: 'sr-only' }, k),
        h('select', { onChange: (e) => setF(k, e.target.value) }, FILTERS[k].map(([v, l]) => h('option', { value: v, selected: f[k] === v }, l)))))));
  const list = h('div', { class: 'rows' });
  mount(h('h1', { class: 'sr-only' }, `Results for ${q}`), bar, list);
  return pagedList({
    container: list, skeleton: () => skeletonRows(5),
    fetchPage: async (page) => {
      const r = await api('/api/search', { q, page, size: 20, type: f.type, date: f.date, duration: f.duration, sort: f.sort });
      if (r.resolved) {                                   // user pasted a URL / ID: jump straight to it
        const to = routeForParsed(r.resolved);
        if (to) navigate(href(to), { replace: true });
        return { items: [], has_more: false };
      }
      return { ...r, items: (r.items || []).map(normItem).filter(Boolean) };
    },
    renderItem: (i) => videoRow(i),
    empty: () => emptyState('search', `No results for "${q}"`, 'Check the spelling, or try fewer filters.'),
  });
}

// --------------------------------------------------------------- LINK --
export function renderLink({ params }) {
  const to = routes.watch({ id: params.v, list: params.list, index: params.index, t: params.t });
  if (params.v || params.list) {
    if (!params.v && params.list) navigate(href(routes.playlist(params.list, { autoplay: 1 })), { replace: true });
    else navigate(href(to), { replace: true });
    if (params.e && params.v) setTimeout(() => playItem({ id: params.v }, { start: +params.t || 0, end: +params.e, force: true }), 0);
  } else navigate('/', { replace: true });
  return null;
}

// -------------------------------------------------------------- WATCH --
export function renderWatch({ params }) {
  let id = params.v;
  const list = params.list || null;
  if (!id && list) { navigate(href(routes.playlist(list, { autoplay: 1 })), { replace: true }); return null; }
  if (!id) { navigate('/', { replace: true }); return null; }

  const start = params.t ? parseInt(params.t, 10) || 0 : 0;
  const slot = h('div', { id: 'playerSlot', class: `player-slot${params.short ? ' short' : ''}` },
    h('div', { class: 'slot-pip' }, icon('mini', 44), h('strong', null, 'Playing in the miniplayer'),
      h('span', { class: 'muted' }, 'Press i, or expand it to bring the player back here.'),
      h('button', { class: 'btn btn-primary', onClick: () => togglePip(false) }, 'Expand player')));
  const info = h('div', { class: 'watch-info' });
  const side = h('aside', { class: 'watch-side', 'aria-label': 'Up next' });
  mount(h('div', { class: `watch${S.settings.theater ? ' theater' : ''}` }, h('div', { class: 'watch-main' }, slot, info), side));

  let dead = false;
  const offs = [];
  let shownId = null;

  // ---- start playback (or just adopt what's already playing)
  const seed = { id, ...(S.current?.id === id ? S.current : {}) };
  if (list) {
    if (S.ctx && S.ctx.id === list) { /* already in this playlist */ }
    else openPlaylistContext(list, { seed: id, index: params.index ? +params.index : null });
  }
  playItem(seed, { start: start || null, keepCtx: !!list || !!S.ctx, autoplay: true });

  // ---- details
  async function paintInfo(vid) {
    if (shownId === vid) return;
    shownId = vid;
    const cur = S.current && S.current.id === vid ? S.current : { id: vid };
    info.replaceChildren(
      h('h1', { class: 'watch-title' }, cur.title || 'Loading…'),
      h('div', { class: 'watch-channel' }, avatar(cur.channel, null, 40), h('div', { class: 'watch-channel-text' }, h('strong', null, cur.channel || ''))),
      h('div', { class: 'skeleton-block' }, h('div', { class: 'sk-line' }), h('div', { class: 'sk-line short' })));
    let data = null;
    try { data = await api('/api/video', { id: vid }, { timeout: 45000 }); }
    catch (err) {
      if (dead || shownId !== vid) return;
      info.replaceChildren(...baseInfo(cur, null), errorBox(err, { id: vid, retry: () => { shownId = null; paintInfo(vid); } }));
      return;
    }
    if (dead || shownId !== vid) return;
    if (S.current?.id === vid) {
      const patch = {};
      if (data.title && (!S.current.title || S.current.title === 'YouTube video')) patch.title = data.title;
      if (data.channel && !S.current.channel) patch.channel = data.channel;
      if (data.duration && !S.current.duration) patch.duration = data.duration;
      Object.assign(S.current, patch);
    }
    info.replaceChildren(...baseInfo({ ...cur, ...data }, data));
    paintComments(vid, data);
  }

  function baseInfo(v, data) {
    const saved = isSaved(v.id);
    const actions = h('div', { class: 'watch-actions' },
      h('button', { class: 'btn', onClick: () => enqueue(v) }, icon('queueAdd', 18), 'Queue'),
      h('button', { class: 'btn', onClick: () => enqueue(v, { next: true }) }, icon('playNext', 18), 'Play next'),
      h('button', { class: 'btn', onClick: (e) => { const on2 = toggleSaved(v); e.currentTarget.replaceChildren(icon(on2 ? 'bookmarkFill' : 'bookmark', 18), on2 ? 'Saved' : 'Save'); } }, icon(saved ? 'bookmarkFill' : 'bookmark', 18), saved ? 'Saved' : 'Save'),
      h('button', { class: 'btn', onClick: () => copyText(watchUrl(v.id, S.ui.time > 5 ? S.ui.time : 0)).then(() => toast('Link copied')) }, icon('share', 18), 'Share'),
      h('button', { class: 'btn', onClick: () => openRoomDialog() }, icon('users', 18), roomActive() ? 'Invite' : 'Watch together'),
      h('button', { class: 'btn', onClick: () => openOnYouTube(v) }, icon('external', 18), 'YouTube'));
    const chHref = v.channel_id || v.channel_handle ? href(routes.channel(v.channel_handle || v.channel_id)) : null;
    const chBlock = h('div', { class: 'watch-channel' }, avatar(v.channel, null, 40),
      h('div', { class: 'watch-channel-text' },
        chHref ? h('a', { href: chHref, class: 'watch-channel-name' }, v.channel) : h('strong', null, v.channel),
        v.subscribers != null && h('span', { class: 'muted' }, `${fmtCount(v.subscribers)} subscribers`)),
      actions);
    const stats = [];
    if (v.live_status === 'is_live') stats.push('Streaming live');
    else if (v.view_count != null) stats.push(`${v.view_count.toLocaleString()} views`);
    if (v.timestamp) stats.push(fmtDate(v.timestamp));
    if (v.like_count != null) stats.push(`${fmtCount(v.like_count)} likes`);
    const desc = v.description || '';
    const chapters = (v.chapters && v.chapters.length ? v.chapters.map((c) => ({ start: c.start, title: c.title })) : chaptersFromDescription(desc));
    const box = h('div', { class: 'desc-box collapsed' },
      h('div', { class: 'desc-stats' }, stats.join(' • ')),
      chapters.length > 1 && h('div', { class: 'chapters' }, chapters.map((c) => h('button', { class: 'chapter', onClick: () => seekTo(c.start) }, h('span', { class: 'ts' }, fmtDuration(c.start)), c.title))),
      desc ? h('div', { class: 'desc-text' }, richText(desc, { onLink: (t) => seekTo(t) })) : h('div', { class: 'muted' }, data ? 'No description.' : ''),
      v.tags?.length > 0 && h('div', { class: 'tags' }, v.tags.slice(0, 8).map((t) => h('a', { href: href(routes.results(t)) }, `#${t.replace(/\s+/g, '')}`))),
      desc.length > 200 && h('button', { class: 'link-btn', onClick: (e) => { const c = box.classList.toggle('collapsed'); e.currentTarget.textContent = c ? 'Show more' : 'Show less'; } }, 'Show more'));
    const speed = h('label', { class: 'select inline' }, 'Speed ',
      h('select', { onChange: (e) => setRate(+e.target.value) }, availableRates().map((r) => h('option', { value: r, selected: r === S.settings.rate }, r === 1 ? 'Normal' : `${r}×`))));
    const pip = h('button', { class: 'btn', 'data-pip-toggle': '', onClick: () => togglePip() }, icon('mini', 18), h('span', { class: 'pip-label' }, 'Miniplayer'));
    queueMicrotask(paintPipButtons);
    return [h('h1', { class: 'watch-title' }, v.title || 'YouTube video'), chBlock, h('div', { class: 'watch-tools' }, speed, pip), box];
  }

  function paintComments(vid, data) {
    if (data?.comment_count === 0) return;
    const wrap = h('section', { class: 'comments' }, h('h2', null, data?.comment_count ? `${data.comment_count.toLocaleString()} Comments` : 'Comments'));
    const body = h('div', { class: 'comment-list' });
    const btn = h('button', { class: 'btn', onClick: async () => {
      btn.disabled = true; btn.textContent = 'Loading comments…';
      try {
        const r = await api('/api/comments', { id: vid, limit: 30 }, { timeout: 90000 });
        btn.remove();
        if (!r.items.length) body.append(h('p', { class: 'muted' }, 'No comments to show.'));
        r.items.forEach((c) => body.append(h('div', { class: 'comment' }, avatar(c.author, c.author_thumbnail, 36),
          h('div', null,
            h('div', { class: 'comment-head' }, c.is_pinned && icon('bookmarkFill', 12), h('strong', null, c.author), c.timestamp && h('span', { class: 'muted' }, timeAgo(c.timestamp))),
            h('div', { class: 'comment-text' }, richText(c.text, { onLink: (t) => seekTo(t) })),
            c.like_count ? h('div', { class: 'muted' }, `👍 ${fmtCount(c.like_count)}`) : null))));
      } catch { btn.disabled = false; btn.textContent = "Couldn't load comments — retry"; }
    } }, 'Show comments');
    wrap.append(btn, body);
    info.append(wrap);
  }

  // ---- side column: playlist panel, queue, related
  function paintSide() {
    side.replaceChildren();
    const c = S.ctx;
    if (c && (c.items.length || c.native)) {
      const total = c.total || c.items.length;
      const listEl = h('div', { class: 'rows' }, c.items.map((it, i) => videoRow(it, { compact: true, index: i + 1, active: i === c.index, actions: null })));
      listEl.addEventListener('click', (e) => {
        const r = e.target.closest('.row'); if (!r || e.target.closest('.card-more')) return;
        const i = [...listEl.children].indexOf(r);
        if (c.native || (e.target.closest('a') && !e.metaKey && !e.ctrlKey)) { e.preventDefault(); playCtxAt(i); if (!c.native) silentReplace(routes.watch({ id: c.items[i].id, list: c.id, index: i + 1 })); }
      });
      const panel = h('details', { class: 'side-panel', open: true },
        h('summary', null, h('div', null, h('strong', null, c.title || 'Playlist'), h('div', { class: 'muted' }, c.isMix ? 'Mix' : `${Math.max(c.index + 1, 1)} / ${total}${c.hasMore ? '+' : ''}`)),
          h('div', { class: 'side-panel-btns' },
            h('button', { class: `icon-btn${S.settings.shuffle ? ' on' : ''}`, 'aria-label': 'Shuffle', title: 'Shuffle', onClick: (ev) => { ev.preventDefault(); saveSettings({ shuffle: !S.settings.shuffle }); } }, icon('shuffle', 18)),
            h('button', { class: 'icon-btn', 'aria-label': 'Close playlist', title: 'Close playlist', onClick: (ev) => { ev.preventDefault(); setCtx(null); } }, icon('x', 18)))),
        listEl,
        c.hasMore && h('button', { class: 'btn full', onClick: () => loadMoreCtx() }, 'Load more'));
      side.append(panel);
      requestAnimationFrame(() => listEl.querySelector('.active')?.scrollIntoView({ block: 'nearest' }));
    }
    if (S.queue.length) {
      side.append(h('details', { class: 'side-panel', open: true }, h('summary', null, h('strong', null, `Queue (${S.queue.length})`),
        h('button', { class: 'link-btn', onClick: (ev) => { ev.preventDefault(); queue.clear(); } }, 'Clear')),
        h('div', { class: 'rows' }, S.queue.slice(0, 20).map((it, i) => videoRow(it, { compact: true, actions: h('button', { class: 'icon-btn', 'aria-label': 'Play now', onClick: () => playQueueAt(i) }, icon('play', 18)) })))));
    }
    const rel = S.related;
    const head = h('div', { class: 'side-head' }, h('strong', null, 'Up next'),
      h('label', { class: 'toggle' }, h('input', { type: 'checkbox', checked: S.settings.autoplay, onChange: (e) => saveSettings({ autoplay: e.target.checked }) }), 'Autoplay'));
    side.append(head);
    if (rel.loading || (rel.for !== S.current?.id)) side.append(skeletonRows(6, true));
    else if (rel.error) side.append(h('div', { class: 'muted pad' }, "Couldn't load suggestions. ", h('button', { class: 'link-btn', onClick: () => loadRelated(S.current, { force: true }) }, 'Retry')));
    else if (!rel.items.length) side.append(h('div', { class: 'muted pad' }, 'No suggestions found.'));
    else side.append(h('div', { class: 'rows' }, rel.items.map((i) => videoRow(i, { compact: true }))));
  }

  paintInfo(id);
  paintSide();
  const repaintSide = debounce(paintSide, 80);
  offs.push(on('ctx', repaintSide), on('queue', repaintSide), on('related', repaintSide));
  offs.push(on('pip', (popped) => slot.classList.toggle('pip', !!popped)));
  offs.push(on('current', (cur) => {
    if (dead || !cur?.id) return;
    if (cur.id !== id) {                                  // auto-advanced to another track: keep URL + details in sync
      id = cur.id;
      silentReplace(routes.watch({ id, list: S.ctx && !S.ctx.native ? S.ctx.id : null, index: S.ctx && S.ctx.index >= 0 ? S.ctx.index + 1 : null }));
      paintInfo(id);
      emit('route:soft');
    } else if (cur.title && shownId === id && !info.querySelector('.desc-box')) {
      const t = info.querySelector('.watch-title'); if (t) t.textContent = cur.title;
    }
  }));
  return () => { dead = true; offs.forEach((o) => o && o()); };
}

// ------------------------------------------------------------ PLAYLIST --
export function renderPlaylist({ params }) {
  const listId = params.list;
  if (!listId) { navigate('/', { replace: true }); return null; }
  const headerBox = h('div', { class: 'pl-head' }, h('div', { class: 'sk-line' }));
  const listEl = h('div', { class: 'rows' });
  mount(h('div', { class: 'playlist-page' }, headerBox, listEl));
  let data = null, dead = false, cleanup = null, items = [];

  const load = async () => {
    try {
      data = await api('/api/playlist', { list: listId, limit: 100 }, { timeout: 60000 });
    } catch (err) {
      if (dead) return;
      headerBox.replaceChildren(errorBox(err, { retry: load }),
        h('div', { class: 'ov-actions' }, h('button', { class: 'btn', onClick: () => { startNativePlaylist(listId, 0); navigate(href(routes.watch({ id: '', list: listId }))); } }, "Play with YouTube's own player")));
      return;
    }
    if (dead) return;
    items = data.items.map(normItem).filter(Boolean);
    headerBox.replaceChildren(
      h('div', { class: 'pl-cover' }, h('img', { src: data.thumbnail || items[0]?.thumbnail || '', alt: '', referrerpolicy: 'no-referrer' })),
      h('div', { class: 'pl-meta' },
        h('h1', null, data.title || 'Playlist'),
        data.channel && h('div', { class: 'muted' }, data.channel),
        h('div', { class: 'muted' }, `${data.count ?? items.length} videos${data.skipped ? ` • ${data.skipped} unavailable hidden` : ''}${data.is_mix ? ' • Mix' : ''}`),
        data.description && h('div', { class: 'muted clamp' }, data.description),
        h('div', { class: 'pl-actions' },
          h('button', { class: 'btn btn-primary', onClick: () => play(0, false) }, icon('play', 18), 'Play all'),
          h('button', { class: 'btn', onClick: () => play(0, true) }, icon('shuffle', 18), 'Shuffle'),
          h('button', { class: 'btn', onClick: () => enqueue(S.ctx?.id === listId ? S.ctx.items : items) }, icon('queueAdd', 18), 'Add to queue'),
          h('button', { class: 'btn', onClick: () => window.open(`https://www.youtube.com/playlist?list=${listId}`, '_blank', 'noopener') }, icon('external', 18), 'YouTube'))));
    items.forEach((it, i) => listEl.append(videoRow(it, { index: i + 1, actions: undefined })));
    listEl.addEventListener('click', (e) => {
      const r = e.target.closest('.row'); if (!r || e.target.closest('.card-more') || e.metaKey || e.ctrlKey) return;
      if (!e.target.closest('a')) return;
      e.preventDefault(); e.stopPropagation();
      play([...listEl.children].indexOf(r), false);
    }, true);
    if (data.has_more) {
      let next = data.next_start, busy = false;
      cleanup = (() => {
        const s = sentinel(async () => {
          if (busy || !next) return; busy = true;
          try {
            const r = await api('/api/playlist', { list: listId, start: next, limit: 100, v: data.is_mix ? items[0]?.id : null }, { timeout: 60000 });
            const have = new Set([...listEl.querySelectorAll('.row')].map((x) => x.dataset.id));
            r.items.map(normItem).filter((x) => x && !have.has(x.id)).forEach((x) => { items.push(x); listEl.append(videoRow(x, { index: items.length })); });
            data.items = items; next = r.has_more ? r.next_start : null; if (!next) s.stop();
          } catch { /* user can scroll again */ } finally { busy = false; }
        });
        listEl.after(s);
        return () => s.stop();
      })();
    }
    if (params.autoplay) { play(0, params.shuffle === '1'); silentReplace(routes.playlist(listId)); }
  };
  function play(index, shuffle) {
    startPlaylist({ ...data, items }, { index, shuffle });
    navigate(href(routes.watch({ id: S.current.id, list: listId, index: S.ctx.index + 1 })));
  }
  load();
  return () => { dead = true; cleanup?.(); };
}

// ------------------------------------------------------------- CHANNEL --
const CH_TABS = [['videos', 'Videos'], ['shorts', 'Shorts'], ['streams', 'Live'], ['playlists', 'Playlists']];

export function renderChannel({ segs }) {
  const ref = segs[1];
  let tab = CH_TABS.some(([k]) => k === segs[2]) ? segs[2] : 'videos';
  if (!ref) { navigate('/', { replace: true }); return null; }
  const head = h('div', { class: 'ch-head' }, h('div', { class: 'ch-banner sk-box' }), h('div', { class: 'sk-line' }));
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  const grid = h('div', { class: 'grid' });
  mount(h('div', { class: 'channel-page' }, head, tabs, grid));
  let dead = false, cleanup = null, headDone = false;

  const paintTabs = () => tabs.replaceChildren(...CH_TABS.map(([k, l]) => h('button', { class: `tab${k === tab ? ' active' : ''}`, role: 'tab', 'aria-selected': String(k === tab), onClick: () => { tab = k; silentReplace(routes.channel(ref, k)); paintTabs(); load(); } }, l)));
  function load() {
    cleanup?.(); grid.replaceChildren();
    [...grid.parentElement.querySelectorAll('.list-status,.sentinel')].forEach((n) => n.remove());
    let next = 1;
    cleanup = pagedList({
      container: grid, skeleton: () => skeletonGrid(8),
      fetchPage: async () => {
        const r = await api('/api/channel', { ref, tab, start: next, limit: 30 }, { timeout: 60000 });
        if (dead) return { items: [], has_more: false };
        if (!headDone && r.title) { headDone = true; paintHead(r); }
        next = r.next_start || next;
        return { ...r, items: (r.items || []).map((i) => normItem({ ...i, channel: i.channel || r.title })).filter(Boolean) };
      },
      renderItem: (i) => videoCard(i, { showAvatar: false }),
      empty: () => emptyState('film', `This channel has no ${tab === 'streams' ? 'live streams' : tab}`, ''),
    });
  }
  function paintHead(r) {
    document.title = `${r.title} – Couchside`;
    head.replaceChildren(
      r.banner && h('div', { class: 'ch-banner' }, h('img', { src: r.banner, alt: '', referrerpolicy: 'no-referrer' })),
      h('div', { class: 'ch-id' }, avatar(r.title, r.avatar, 96),
        h('div', null, h('h1', null, r.title, r.verified && h('span', { class: 'verified', title: 'Verified' }, icon('check', 14))),
          h('div', { class: 'muted' }, [r.handle, r.subscribers != null ? `${fmtCount(r.subscribers)} subscribers` : null].filter(Boolean).join(' • ')),
          r.description && h('div', { class: 'muted clamp' }, r.description))));
  }
  paintTabs();
  load();
  return () => { dead = true; cleanup?.(); };
}

// ------------------------------------------------------ HISTORY / SAVED --
export function renderHistory() {
  const listEl = h('div', { class: 'rows' });
  const paint = () => {
    listEl.replaceChildren(...S.history.map((i) => videoRow(i, { inHistory: true })));
    if (!S.history.length) listEl.append(emptyState('history', 'Nothing watched yet', 'Videos you play will show up here.'));
  };
  paint();
  mount(h('div', { class: 'page-head' }, h('h1', null, 'Watch history'),
    h('button', { class: 'btn', onClick: () => { if (confirm('Clear all watch history?')) { clearHistory(); paint(); } } }, icon('trash', 18), 'Clear all')), listEl);
  return on('history', paint);
}

export function renderSaved() {
  const listEl = h('div', { class: 'rows' });
  const paint = () => {
    listEl.replaceChildren(...S.saved.map((i) => videoRow(i, {
      actions: h('button', { class: 'icon-btn', 'aria-label': 'Remove from Saved', title: 'Remove', onClick: () => { toggleSaved(i); paint(); } }, icon('x', 18)),
    })));
    if (!S.saved.length) listEl.append(emptyState('bookmark', 'No saved videos', 'Use "Save" on any video to keep it for later.'));
  };
  paint();
  mount(h('div', { class: 'page-head' }, h('h1', null, 'Saved'),
    S.saved.length > 0 && h('button', { class: 'btn', onClick: () => enqueue(S.saved) }, icon('queueAdd', 18), 'Queue all'),
    S.saved.length > 0 && h('button', { class: 'btn', onClick: () => { if (confirm('Remove all saved videos?')) { clearSaved(); paint(); } } }, icon('trash', 18), 'Clear')), listEl);
  return null;
}

export const VIEWS = {
  home: renderHome, results: renderResults, watch: renderWatch, link: renderLink,
  playlist: renderPlaylist, channel: renderChannel, history: renderHistory, saved: renderSaved, room: renderRoom, feed: renderFeed, library: renderLibrary,
};
