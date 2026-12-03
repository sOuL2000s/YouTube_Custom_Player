// Reusable UI building blocks: cards, rows, chips, menus, skeletons, error boxes.
import { h, icon, clear, fmtDuration, fmtViews, timeAgo, initialOf, hueOf, thumbFor, copyText, watchUrl } from './util.js';
import { S, emit, toggleSaved, isSaved, removeHistory } from './state.js';
import { navigate } from './router.js';
import { href, routes } from './parse.js';
import { playItem, enqueue, openOnYouTube } from './player.js';
import { toast } from './toast.js';

// ------------------------------------------------------------------ pieces --
export function avatar(name, src, size = 36) {
  const box = h('span', { class: 'avatar', style: `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.45)}px;background:hsl(${hueOf(name || '?')} 45% 40%)` }, initialOf(name));
  if (src) {
    const img = h('img', { src, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => img.remove());
    box.append(img);
  }
  return box;
}

export function thumb(item, { badge = true } = {}) {
  const wrap = h('div', { class: 'thumb' });
  const img = h('img', { alt: '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer', src: item.thumbnail || (item.id ? thumbFor(item.id) : '') });
  let tried = 0;
  img.addEventListener('error', () => {
    tried++;
    if (item.id && tried === 1) img.src = `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg`;
    else if (item.id && tried === 2) img.src = `https://i.ytimg.com/vi/${item.id}/default.jpg`;
    else img.style.visibility = 'hidden';
  });
  wrap.append(img);
  if (badge) {
    if (item.live_status === 'is_live') wrap.append(h('span', { class: 'badge badge-live' }, 'LIVE'));
    else if (item.live_status === 'is_upcoming') wrap.append(h('span', { class: 'badge badge-up' }, 'UPCOMING'));
    else if (item.duration) wrap.append(h('span', { class: 'badge' }, fmtDuration(item.duration)));
    if (item.kind === 'playlist') wrap.append(h('span', { class: 'badge badge-list' }, icon('playlist', 14), item.video_count != null ? `${item.video_count} videos` : 'Playlist'));
  }
  return wrap;
}

export function metaLine(item) {
  const bits = [];
  if (item.live_status === 'is_live' && item.viewers != null) bits.push(`${fmtViews(item.viewers).replace('views', 'watching').replace('view', 'watching')}`);
  else if (item.view_count != null) bits.push(fmtViews(item.view_count));
  const when = item.timestamp ? timeAgo(item.timestamp) : '';
  if (when) bits.push(when);
  return bits.join(' • ');
}

export function chip(label, { active = false, onClick, title } = {}) {
  return h('button', { class: `chip${active ? ' active' : ''}`, title, 'aria-pressed': String(!!active), onClick }, label);
}

export function iconButton(name, label, onClick, cls = '') {
  return h('button', { class: `icon-btn ${cls}`, 'aria-label': label, title: label, onClick }, icon(name, 20));
}

// --------------------------------------------------------------- targets --
function openItem(item, { ctx = null } = {}) {
  if (item.kind === 'playlist') return navigate(href(routes.playlist(item.id)));
  if (item.kind === 'channel') return navigate(href(routes.channel(item.handle || item.id)));
  playItem(item);
  navigate(href(routes.watch({ id: item.id })));
}

export function itemHref(item) {
  if (item.kind === 'playlist') return href(routes.playlist(item.id));
  if (item.kind === 'channel') return href(routes.channel(item.handle || item.id));
  return href(routes.watch({ id: item.id }));
}

function link(item, cls, ...children) {
  return h('a', {
    class: cls, href: itemHref(item),
    onClick: (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
      e.preventDefault();
      openItem(item);
    },
  }, ...children);
}

// -------------------------------------------------------------- context menu --
let openMenu = null;
export function closeMenu() {
  if (openMenu) { openMenu.remove(); openMenu = null; }
}

export function showMenu(anchor, entries) {
  closeMenu();
  const menu = h('div', { class: 'menu', role: 'menu' }, entries.filter(Boolean).map((e) =>
    e === '-' ? h('hr') : e.header ? h('div', { class: 'menu-head' }, e.avatar || '', h('div', null, h('strong', null, e.label), e.sub && h('div', { class: 'muted small' }, e.sub))) : h('button', { class: 'menu-item', role: 'menuitem', onClick: () => { closeMenu(); e.onClick(); } }, icon(e.icon || 'info', 18), e.label)));
  document.body.append(menu);
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  const left = Math.min(Math.max(8, r.right - mw), window.innerWidth - mw - 8);
  const top = r.bottom + mh + 8 > window.innerHeight ? Math.max(8, r.top - mh - 4) : r.bottom + 4;
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  openMenu = menu;
  menu.querySelector('button')?.focus();
  setTimeout(() => {
    const off = (e) => { if (!menu.contains(e.target)) { closeMenu(); document.removeEventListener('pointerdown', off, true); } };
    document.addEventListener('pointerdown', off, true);
  });
  menu.addEventListener('keydown', (e) => {
    const items = [...menu.querySelectorAll('button')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
    else if (e.key === 'Escape') { closeMenu(); anchor.focus(); }
  });
}

export function itemMenuEntries(item, { inHistory = false } = {}) {
  if (item.kind === 'playlist') {
    return [
      { icon: 'play', label: 'Play playlist', onClick: () => navigate(href(routes.playlist(item.id, { autoplay: true }))) },
      { icon: 'external', label: 'Open on YouTube', onClick: () => window.open(`https://www.youtube.com/playlist?list=${item.id}`, '_blank', 'noopener') },
      { icon: 'link', label: 'Copy link', onClick: () => copyText(`https://www.youtube.com/playlist?list=${item.id}`).then(() => toast('Link copied')) },
    ];
  }
  if (item.kind === 'channel') return [];
  return [
    { icon: 'playNext', label: 'Play next', onClick: () => enqueue(item, { next: true }) },
    { icon: 'queueAdd', label: 'Add to queue', onClick: () => enqueue(item) },
    { icon: isSaved(item.id) ? 'bookmarkFill' : 'bookmark', label: isSaved(item.id) ? 'Remove from Saved' : 'Save for later', onClick: () => { const on = toggleSaved(item); toast(on ? 'Saved' : 'Removed from Saved'); } },
    '-',
    { icon: 'link', label: 'Copy link', onClick: () => copyText(watchUrl(item.id)).then(() => toast('Link copied')) },
    { icon: 'external', label: 'Open on YouTube', onClick: () => openOnYouTube(item) },
    inHistory && '-',
    inHistory && { icon: 'trash', label: 'Remove from history', onClick: () => { removeHistory(item.id); emit('history'); } },
  ];
}

function moreBtn(item, opts) {
  const entries = itemMenuEntries(item, opts);
  if (!entries.length) return null;
  const b = h('button', { class: 'icon-btn card-more', 'aria-label': 'More actions', title: 'More actions', 'aria-haspopup': 'menu' }, icon('more', 20));
  b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); showMenu(b, itemMenuEntries(item, opts)); });
  return b;
}

// ------------------------------------------------------------------ cards --
/** Grid card (home, channel, playlist grids). */
export function videoCard(item, opts = {}) {
  const channelLink = item.channel_id || item.channel_handle
    ? href(routes.channel(item.channel_handle || item.channel_id)) : null;
  return h('article', { class: `card${item.kind === 'playlist' ? ' card-playlist' : ''}` },
    link(item, 'card-thumb', thumb(item), opts.progress != null && h('div', { class: 'progress-bar' }, h('i', { style: `width:${Math.round(opts.progress * 100)}%` }))),
    h('div', { class: 'card-body' },
      opts.showAvatar !== false && item.kind !== 'playlist' && (channelLink
        ? h('a', { href: channelLink, class: 'card-avatar', tabindex: '-1', 'aria-hidden': 'true' }, avatar(item.channel, item.channel_avatar, 36))
        : h('span', { class: 'card-avatar' }, avatar(item.channel, item.channel_avatar, 36))),
      h('div', { class: 'card-text' },
        link(item, 'card-title', item.title || 'Untitled'),
        item.channel && (channelLink ? h('a', { class: 'card-sub', href: channelLink }, item.channel) : h('div', { class: 'card-sub' }, item.channel)),
        h('div', { class: 'card-sub' }, metaLine(item) || (item.kind === 'playlist' ? 'Playlist' : ''))),
      moreBtn(item, opts)));
}

/** Horizontal row (search results, up-next, history, saved, playlist items). */
export function videoRow(item, opts = {}) {
  const { compact = false, index = null, active = false, actions = null } = opts;
  if (item.kind === 'channel') return channelRow(item);
  const row = h('article', { class: `row${compact ? ' row-compact' : ''}${active ? ' active' : ''}`, 'data-id': item.id },
    index != null && h('span', { class: 'row-index' }, active ? icon('play', 14) : String(index)),
    link(item, 'row-thumb', thumb(item)),
    h('div', { class: 'row-text' },
      link(item, 'row-title', item.title || 'Untitled'),
      item.channel && h('div', { class: 'row-sub' }, item.channel),
      metaLine(item) && h('div', { class: 'row-sub' }, metaLine(item)),
      !compact && item.description && h('div', { class: 'row-desc' }, item.description)),
    actions || moreBtn(item, opts));
  return row;
}

export function channelRow(ch) {
  const to = href(routes.channel(ch.handle || ch.id));
  return h('article', { class: 'row row-channel' },
    h('a', { class: 'row-avatar', href: to, onClick: (e) => { e.preventDefault(); navigate(to); } }, avatar(ch.title || ch.channel, ch.thumbnail || ch.avatar, 128)),
    h('div', { class: 'row-text' },
      h('a', { class: 'row-title', href: to, onClick: (e) => { e.preventDefault(); navigate(to); } }, ch.title || ch.channel || 'Channel'),
      h('div', { class: 'row-sub' }, [ch.handle, ch.subscribers != null ? `${fmtViews(ch.subscribers).replace(' views', '')} subscribers` : null].filter(Boolean).join(' • ')),
      ch.description && h('div', { class: 'row-desc' }, ch.description)));
}

// --------------------------------------------------------- states / loading --
export function skeletonGrid(n = 12) {
  return h('div', { class: 'grid', 'aria-busy': 'true' }, Array.from({ length: n }, () =>
    h('div', { class: 'card sk' }, h('div', { class: 'thumb sk-box' }), h('div', { class: 'card-body' }, h('span', { class: 'sk-circle' }), h('div', { class: 'card-text' }, h('div', { class: 'sk-line' }), h('div', { class: 'sk-line short' }))))));
}

export function skeletonRows(n = 6, compact = false) {
  return h('div', { class: 'rows', 'aria-busy': 'true' }, Array.from({ length: n }, () =>
    h('div', { class: `row sk${compact ? ' row-compact' : ''}` }, h('div', { class: 'row-thumb sk-box' }), h('div', { class: 'row-text' }, h('div', { class: 'sk-line' }), h('div', { class: 'sk-line short' })))));
}

export function emptyState(ic, title, text, action) {
  return h('div', { class: 'empty-state' }, icon(ic, 56), h('h2', null, title), text && h('p', null, text),
    action && h('button', { class: 'btn btn-primary', onClick: action.onClick }, action.label));
}

/** Friendly error box with the right recovery action for each backend error kind. */
export function errorBox(err, { retry = null, id = null } = {}) {
  const code = err?.code || '';
  const map = {
    bot_check: ['YouTube is asking the server to prove it is not a bot', 'This happens on shared cloud IPs. The embedded player still works; metadata may be limited. The site owner can fix this by setting YT_COOKIES or YT_PROXY on the backend.'],
    private: ['This is private', 'Private content can not be loaded. Sign in on YouTube to view it.'],
    not_found: ['Not found', 'It may have been removed, or the link is wrong.'],
    rate_limited: ['Too many requests', 'YouTube is rate-limiting the server. Wait a minute and retry.'],
    offline: ['Backend not reachable', 'The server could not be contacted. Check your connection or try again shortly.'],
  };
  const [title, text] = map[code] || ['Something went wrong', err?.message || 'Unexpected error.'];
  return h('div', { class: 'error-box', role: 'alert' }, icon('alert', 40), h('h3', null, title), h('p', null, text),
    h('div', { class: 'ov-actions' },
      retry && h('button', { class: 'btn btn-primary', onClick: retry }, 'Try again'),
      id && h('button', { class: 'btn', onClick: () => window.open(watchUrl(id), '_blank', 'noopener') }, 'Open on YouTube')));
}

/** Infinite scroll sentinel: calls load() when it comes into view. */
export function sentinel(load) {
  const el = h('div', { class: 'sentinel' });
  const io = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) load();
  }, { rootMargin: '600px' });
  queueMicrotask(() => io.observe(el));
  el.stop = () => io.disconnect();
  return el;
}

export { clear };
