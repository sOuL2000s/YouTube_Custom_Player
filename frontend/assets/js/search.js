// Top-bar search: suggestions (keyboard navigable), recent searches, URL/ID detection.
import { $, h, icon, debounce } from './util.js';
import { S, pushRecent, removeRecent } from './state.js';
import { api, backend } from './api.js';
import { navigate } from './router.js';
import { parseInput, routeForParsed, routes, href } from './parse.js';
import { toast } from './toast.js';

let input, box, list, items = [], active = -1, ctl = null;

export function initSearch() {
  input = $('#searchInput');
  box = $('#suggestBox');
  const form = $('#searchForm');
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(input.value); });
  $('#searchClear').addEventListener('click', () => { input.value = ''; input.focus(); refresh(); updateClear(); });

  input.addEventListener('input', () => { updateClear(); refresh(); });
  input.addEventListener('focus', refresh);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!items.length) return;
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      highlight();
      input.value = items[active].text;
    } else if (e.key === 'Escape') { close(); input.blur(); }
  });
  document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#searchForm')) close(); });
  updateClear();
}

const updateClear = () => { $('#searchClear').hidden = !input.value; };

export function focusSearch() { input.focus(); input.select(); }
export function setSearchText(t) { if (input) { input.value = t || ''; updateClear(); } }

/** Decide what a submitted string means: a URL/ID jumps there, anything else is a search. */
export function submit(raw) {
  const text = (raw || '').trim();
  close();
  if (!text) return;
  const parsed = parseInput(text);
  if (parsed.type !== 'search') {
    const to = routeForParsed(parsed, { autoplay: true });
    if (to) { input.blur(); navigate(href(to)); return; }
    toast("Sorry, that link isn't something I can open.");
    return;
  }
  pushRecent(text);
  input.blur();
  navigate(href(routes.results(text)));
}

const refresh = debounce(async () => {
  const q = input.value.trim();
  const mine = ++seq;
  if (!q) {
    items = S.recent.map((t) => ({ text: t, recent: true }));
    return render();
  }
  const p = parseInput(q);
  if (p.type !== 'search') {
    items = [{ text: q, link: describe(p) }];
    return render();
  }
  items = S.recent.filter((t) => t.toLowerCase().includes(q.toLowerCase())).slice(0, 3).map((t) => ({ text: t, recent: true }));
  render();
  if (!backend.live) return;                      // don't wake the server for typing suggestions
  ctl?.abort();
  ctl = new AbortController();
  try {
    const r = await api('/api/suggest', { q, hl: (navigator.language || 'en').split('-')[0] }, { signal: ctl.signal, wait: false, timeout: 6000, retry: false });
    if (mine !== seq || input.value.trim() !== q) return;
    const have = new Set(items.map((i) => i.text.toLowerCase()));
    items = [...items, ...(Array.isArray(r) ? r : []).filter((s) => !have.has(s.toLowerCase())).map((text) => ({ text }))].slice(0, 10);
    render();
  } catch { /* suggestions are optional */ }
}, 140);
let seq = 0;

function describe(p) {
  return ({ video: 'Open video', playlist: 'Open playlist', channel: 'Open channel', clip: 'Open clip', home: 'Open YouTube' })[p.type] || 'Open link';
}

function render() {
  active = -1;
  box.replaceChildren();
  if (!items.length || document.activeElement !== input) { box.hidden = true; input.setAttribute('aria-expanded', 'false'); return; }
  items.forEach((it, i) => {
    box.append(h('div', { class: 'suggest-item', role: 'option', 'data-i': i,
      onMousedown: (e) => { e.preventDefault(); input.value = it.text; submit(it.text); } },
    icon(it.link ? 'link' : it.recent ? 'history' : 'search', 18),
    h('span', { class: 'suggest-text' }, it.text),
    it.link && h('span', { class: 'muted' }, it.link),
    it.recent && h('button', { class: 'icon-btn', 'aria-label': `Remove ${it.text}`, title: 'Remove',
      onMousedown: (e) => { e.preventDefault(); e.stopPropagation(); removeRecent(it.text); items.splice(i, 1); render(); } }, icon('x', 16))));
  });
  box.hidden = false;
  input.setAttribute('aria-expanded', 'true');
}

function highlight() {
  [...box.children].forEach((c, i) => c.classList.toggle('active', i === active));
}

function close() { items = []; if (box) { box.hidden = true; box.replaceChildren(); } input?.setAttribute('aria-expanded', 'false'); }
