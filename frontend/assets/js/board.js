// The shared whiteboard: a full-screen sheet everybody in the room draws on at the same time.
//
// * One fixed 1600 x 900 virtual canvas, scaled to fit any screen. Everything is stored on the server as strokes
//   (flat [x, y, x, y ...] lists), so people who join later - or reconnect - see the whole board.
// * Drawing is live: points are sent in small batches while the pen is down, so others watch strokes grow.
// * Tools: pen, highlighter, eraser, line, arrow, rectangle, ellipse, text. Undo / redo remove or restore your own
//   strokes only; "clear" empties the board for everyone (asks twice).
// * Mouse, touch and pen (pressure-less, palm friendly) all work; keyboard shortcuts while the board is open.
import { h, icon, uid } from './util.js';
import { on, emit } from './state.js';
import { R, sendDraw, memberName } from './room.js';
import { toast } from './toast.js';

export const BOARD_W = 1600;
export const BOARD_H = 900;
const MAX_LOCAL_POINTS = 7000;              // the server keeps 8000 per stroke; we start a fresh stroke before that

const TOOLS = [
  ['pen', 'pencil', 'Pen', 'p'], ['marker', 'marker', 'Highlighter', 'h'], ['eraser', 'eraser', 'Eraser', 'e'],
  ['line', 'lineTool', 'Line', 'l'], ['arrow', 'arrowTool', 'Arrow', 'a'], ['rect', 'rectTool', 'Rectangle', 'r'],
  ['ellipse', 'ellipseTool', 'Ellipse', 'o'], ['text', 'textTool', 'Text', 't'],
];
const COLORS = ['#111111', '#e53935', '#fb8c00', '#fdd835', '#43a047', '#00acc1', '#1e88e5', '#8e24aa', '#6d4c41', '#ffffff'];
const newId = () => `${uid()}${(R.mid || '').slice(0, 4)}`.slice(0, 24);
const SHAPES = new Set(['line', 'arrow', 'rect', 'ellipse']);

const B = {
  open: false, built: false,
  tool: 'pen', color: '#111111', size: 4,
  redo: [],                                  // my undone strokes, newest last
  cur: null,                                 // the stroke I am drawing right now
  sent: 0,                                   // how many points of cur were already sent
  flushTimer: null,
  cursors: new Map(),                        // mid -> { x, y, at, el }
  lastCursorSent: 0,
  dirty: true, cacheDirty: true, cachedN: 0, raf: 0,
  cssW: 0, cssH: 0, scale: 1, dpr: 1,
  unseen: 0, lastNotice: 0,
  clearArmed: 0,
  textBox: null,
};
let el = {};                                 // dom handles
let cache = null;                            // offscreen canvas with every settled stroke
let ro = null;

export const boardOpen = () => B.open;
export const boardUnseen = () => B.unseen;

// ---------------------------------------------------------------- drawing --
function line(ctx, pts) {
  const n = pts.length / 2;
  ctx.beginPath();
  if (n === 1) { ctx.arc(pts[0], pts[1], ctx.lineWidth / 2, 0, Math.PI * 2); ctx.fillStyle = ctx.strokeStyle; ctx.fill(); return; }
  ctx.moveTo(pts[0], pts[1]);
  if (n === 2) { ctx.lineTo(pts[2], pts[3]); ctx.stroke(); return; }
  for (let i = 1; i < n - 1; i++) {
    const mx = (pts[i * 2] + pts[i * 2 + 2]) / 2;
    const my = (pts[i * 2 + 1] + pts[i * 2 + 3]) / 2;
    ctx.quadraticCurveTo(pts[i * 2], pts[i * 2 + 1], mx, my);
  }
  ctx.lineTo(pts[n * 2 - 2], pts[n * 2 - 1]);
  ctx.stroke();
}

export const textSize = (size) => 14 + size * 3;

/** Paint one stroke. `ctx` is already scaled so that 1 unit = 1 virtual board pixel. */
export function paintStroke(ctx, st) {
  const p = st.pts;
  if (!p || p.length < 2) return;
  ctx.save();
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.strokeStyle = ctx.fillStyle = st.color;
  ctx.lineWidth = st.size;
  switch (st.tool) {
    case 'marker':
      ctx.globalAlpha = 0.38; ctx.lineWidth = st.size * 3; ctx.lineCap = 'butt';
      line(ctx, p); break;
    case 'eraser':
      ctx.globalCompositeOperation = 'destination-out'; ctx.lineWidth = st.size * 4; ctx.strokeStyle = '#000';
      line(ctx, p); break;
    case 'line': case 'arrow': {
      if (p.length < 4) break;
      const [x0, y0, x1, y1] = p;
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
      if (st.tool === 'arrow' && (x0 !== x1 || y0 !== y1)) {
        const a = Math.atan2(y1 - y0, x1 - x0);
        const len = Math.max(14, st.size * 4);
        ctx.beginPath();
        ctx.moveTo(x1 - len * Math.cos(a - 0.45), y1 - len * Math.sin(a - 0.45));
        ctx.lineTo(x1, y1);
        ctx.lineTo(x1 - len * Math.cos(a + 0.45), y1 - len * Math.sin(a + 0.45));
        ctx.stroke();
      }
      break;
    }
    case 'rect':
      if (p.length >= 4) ctx.strokeRect(Math.min(p[0], p[2]), Math.min(p[1], p[3]), Math.abs(p[2] - p[0]), Math.abs(p[3] - p[1]));
      break;
    case 'ellipse':
      if (p.length >= 4) {
        ctx.beginPath();
        ctx.ellipse((p[0] + p[2]) / 2, (p[1] + p[3]) / 2, Math.abs(p[2] - p[0]) / 2 || 0.5, Math.abs(p[3] - p[1]) / 2 || 0.5, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
      break;
    case 'text':
      ctx.font = `600 ${textSize(st.size)}px Roboto, "Segoe UI", system-ui, sans-serif`;
      ctx.textBaseline = 'top';
      ctx.fillText(st.text || '', p[0], p[1]);
      break;
    default:
      line(ctx, p);
  }
  ctx.restore();
}

function settledCount() {
  const b = R.board;
  let i = 0;
  while (i < b.length && b[i].done) i++;
  return i;
}

function schedule() {
  B.dirty = true;
  if (!B.raf && B.open) B.raf = requestAnimationFrame(render);
}

function render() {
  B.raf = 0;
  if (!B.open || !el.cv) return;
  const { cv } = el;
  const ctx = cv.getContext('2d');
  const k = B.scale * B.dpr;
  if (!cache) cache = document.createElement('canvas');
  if (cache.width !== cv.width || cache.height !== cv.height) { cache.width = cv.width; cache.height = cv.height; B.cacheDirty = true; }
  const cctx = cache.getContext('2d');
  if (B.cacheDirty) { cctx.setTransform(1, 0, 0, 1, 0, 0); cctx.clearRect(0, 0, cache.width, cache.height); B.cachedN = 0; B.cacheDirty = false; }
  const settled = settledCount();
  if (B.cachedN < settled) {
    cctx.setTransform(k, 0, 0, k, 0, 0);
    for (; B.cachedN < settled; B.cachedN++) paintStroke(cctx, R.board[B.cachedN]);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.drawImage(cache, 0, 0);
  ctx.setTransform(k, 0, 0, k, 0, 0);
  // strokes still being drawn (by anybody) and the ones that finished after them
  for (let i = B.cachedN; i < R.board.length; i++) {
    const st = R.board[i];
    paintStroke(ctx, st);
  }
  B.dirty = false;
  paintCursors();
}

function rebuild() { B.cacheDirty = true; schedule(); }

// ----------------------------------------------------------------- layout --
function layout() {
  if (!el.stage) return;
  const cs = getComputedStyle(el.stage);
  const w = el.stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const hgt = el.stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  if (w < 10 || hgt < 10) return;
  const scale = Math.min(w / BOARD_W, hgt / BOARD_H);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cssW = Math.floor(BOARD_W * scale), cssH = Math.floor(BOARD_H * scale);
  if (cssW === B.cssW && cssH === B.cssH && dpr === B.dpr) return;
  Object.assign(B, { scale: cssW / BOARD_W, cssW, cssH, dpr });
  el.cv.style.width = `${cssW}px`; el.cv.style.height = `${cssH}px`;
  el.cv.width = Math.round(cssW * dpr); el.cv.height = Math.round(cssH * dpr);
  el.paper.style.width = `${cssW}px`; el.paper.style.height = `${cssH}px`;
  rebuild();
}

function toBoard(ev) {
  const r = el.cv.getBoundingClientRect();
  const x = (ev.clientX - r.left) / (r.width / BOARD_W);
  const y = (ev.clientY - r.top) / (r.height / BOARD_H);
  return [Math.max(0, Math.min(BOARD_W, Math.round(x))), Math.max(0, Math.min(BOARD_H, Math.round(y)))];
}

// ------------------------------------------------------------ my own pen --
function begin(ev) {
  if (ev.button > 0 && ev.pointerType === 'mouse') return;
  finishText(true);
  const [x, y] = toBoard(ev);
  if (B.tool === 'text') { openTextBox(ev, x, y); return; }
  ev.preventDefault();
  try { el.cv.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
  startStroke(x, y);
  B.pointer = ev.pointerId;
}

function startStroke(x, y) {
  const st = { id: newId(), mid: R.mid, tool: B.tool, color: B.color, size: B.size, pts: [x, y], done: false };
  B.cur = st; B.sent = 0; B.redo = [];
  R.board.push(st);
  sendDraw({ op: 'begin', id: st.id, tool: st.tool, color: st.color, size: st.size, pts: [x, y] });
  B.sent = 2;
  paintRedoState();
  schedule();
}

function move(ev) {
  if (!B.cur || ev.pointerId !== B.pointer) { cursorMove(ev); return; }
  const events = ev.getCoalescedEvents ? ev.getCoalescedEvents() : [];
  for (const e of (events.length ? events : [ev])) {
    const [x, y] = toBoard(e);
    const st = B.cur;
    if (SHAPES.has(st.tool)) { st.pts = [st.pts[0], st.pts[1], x, y]; continue; }
    const n = st.pts.length;
    if (Math.abs(st.pts[n - 2] - x) + Math.abs(st.pts[n - 1] - y) < 2) continue;      // ignore jitter
    st.pts.push(x, y);
    if (st.pts.length / 2 >= MAX_LOCAL_POINTS) { flush(); endStroke(); startStroke(x, y); }
  }
  cursorMove(ev);
  schedule();
  if (!B.flushTimer) B.flushTimer = setTimeout(flush, 55);
}

function flush() {
  B.flushTimer = null;
  const st = B.cur;
  if (!st) return;
  if (SHAPES.has(st.tool)) {
    if (st.pts.length === 4) sendDraw({ op: 'pts', id: st.id, pts: st.pts.slice() });
    return;
  }
  if (st.pts.length > B.sent) {
    sendDraw({ op: 'pts', id: st.id, pts: st.pts.slice(B.sent) });
    B.sent = st.pts.length;
  }
}

function endStroke() {
  const st = B.cur;
  if (!st) return;
  clearTimeout(B.flushTimer); B.flushTimer = null;
  B.cur = null; B.pointer = null;
  st.done = true;
  if (SHAPES.has(st.tool)) {
    if (st.pts.length < 4) st.pts = [st.pts[0], st.pts[1], st.pts[0], st.pts[1]];
    sendDraw({ op: 'end', id: st.id, pts: st.pts.slice() });
  } else {
    sendDraw({ op: 'end', id: st.id, pts: st.pts.slice(B.sent) });
  }
  B.sent = 0;
  paintRedoState();
  schedule();
}

function cursorMove(ev) {
  const now = performance.now();
  if (now - B.lastCursorSent < 80) return;
  B.lastCursorSent = now;
  const [x, y] = toBoard(ev);
  sendDraw({ op: 'cursor', x, y });
}

// ------------------------------------------------------------------- text --
function openTextBox(ev, x, y) {
  const rect = el.cv.getBoundingClientRect();
  const input = h('input', { class: 'board-text', type: 'text', maxlength: '300', 'aria-label': 'Text to place on the board', autocomplete: 'off', spellcheck: 'false' });
  const fs = textSize(B.size) * B.scale;
  input.style.cssText = `left:${(x / BOARD_W) * rect.width}px;top:${(y / BOARD_H) * rect.height}px;font-size:${fs}px;color:${B.color === '#ffffff' ? '#999' : B.color}`;
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finishText(true); }
    if (e.key === 'Escape') { e.preventDefault(); finishText(false); }
  });
  input.addEventListener('blur', () => setTimeout(() => finishText(true), 0));
  el.paper.append(input);
  B.textBox = { input, x, y, tool: B.tool, color: B.color, size: B.size };
  setTimeout(() => input.focus(), 0);
}

function finishText(commit) {
  const t = B.textBox;
  if (!t) return;
  B.textBox = null;
  const text = t.input.value.replace(/\s+/g, ' ').trim();
  t.input.remove();
  if (!commit || !text) return;
  const st = { id: newId(), mid: R.mid, tool: 'text', color: t.color, size: t.size, pts: [t.x, t.y], text, done: true };
  R.board.push(st);
  B.redo = [];
  sendDraw({ op: 'add', stroke: { id: st.id, tool: 'text', color: st.color, size: st.size, pts: st.pts, text } });
  paintRedoState();
  schedule();
}

// ---------------------------------------------------------- undo and more --
export function undo() {
  finishText(true);
  if (B.cur) endStroke();
  for (let i = R.board.length - 1; i >= 0; i--) {
    const st = R.board[i];
    if (st.mid === R.mid && st.done) {
      R.board.splice(i, 1);
      B.redo.push(st);
      sendDraw({ op: 'remove', id: st.id });
      rebuild(); paintRedoState();
      return true;
    }
  }
  return false;
}

export function redo() {
  const st = B.redo.pop();
  if (!st) return false;
  R.board.push(st);
  const { id, tool, color, size, pts, text } = st;
  sendDraw({ op: 'add', stroke: { id, tool, color, size, pts, ...(text ? { text } : {}) } });
  schedule(); paintRedoState();
  return true;
}

function clearAll() {
  R.board = [];
  B.redo = [];
  sendDraw({ op: 'clear' });
  rebuild(); paintRedoState();
}

function armClear() {
  if (!R.board.length) { toast('The board is already empty.', { timeout: 1800 }); return; }
  const btn = el.clear;
  if (B.clearArmed) { clearTimeout(B.clearArmed); B.clearArmed = 0; btn.classList.remove('armed'); btn.querySelector('span.lbl').textContent = 'Clear'; clearAll(); return; }
  btn.classList.add('armed');
  btn.querySelector('span.lbl').textContent = 'Clear for everyone?';
  B.clearArmed = setTimeout(() => { B.clearArmed = 0; btn.classList.remove('armed'); btn.querySelector('span.lbl').textContent = 'Clear'; }, 3500);
}

/** A PNG of the board as everybody sees it, on white paper. */
export function exportPng(scale = 1.5) {
  const c = document.createElement('canvas');
  c.width = Math.round(BOARD_W * scale); c.height = Math.round(BOARD_H * scale);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, c.width, c.height);
  const layer = document.createElement('canvas');          // erasers must only cut ink, not the paper
  layer.width = c.width; layer.height = c.height;
  const lctx = layer.getContext('2d');
  lctx.setTransform(scale, 0, 0, scale, 0, 0);
  for (const st of R.board) paintStroke(lctx, st);
  ctx.drawImage(layer, 0, 0);
  return new Promise((res) => c.toBlob(res, 'image/png'));
}

async function savePng() {
  if (!R.board.length) { toast('Nothing on the board yet.', { timeout: 1800 }); return; }
  const blob = await exportPng();
  if (!blob) { toast('Could not make the picture.'); return; }
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: `whiteboard-${R.code || 'room'}.png` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  toast('Whiteboard saved as a picture.', { timeout: 2200 });
}

// ------------------------------------------------------- what others do ----
function onDraw(d) {
  if (!d) return;
  const mine = d.mid === R.mid;
  switch (d.op) {
    case 'cursor':
      if (!mine) showCursor(d.mid, d.x, d.y);
      return;
    case 'clear':
      R.board = []; B.redo = []; B.cur = null;
      if (B.open && !mine) toast(`${memberName(d.mid)} cleared the board.`, { timeout: 2500 });
      rebuild(); paintRedoState();
      return;
    case 'remove': {
      const i = R.board.findIndex((s) => s.id === d.id);
      if (i >= 0) { R.board.splice(i, 1); rebuild(); }
      return;
    }
    case 'begin': case 'add': {
      if (mine || !d.stroke || R.board.some((s) => s.id === d.stroke.id)) return;
      R.board.push({ ...d.stroke, done: d.op === 'add' || !!d.stroke.done });
      noteActivity(d.stroke.mid);
      schedule();
      return;
    }
    case 'pts': case 'end': {
      if (mine) return;
      const st = R.board.find((s) => s.id === d.id);
      if (!st) return;
      if (d.pts?.length) { if (d.replace) st.pts = d.pts.slice(0, 4); else st.pts.push(...d.pts); }
      if (d.op === 'end') st.done = true;
      schedule();
      return;
    }
    default:
  }
}

function noteActivity(mid) {
  if (B.open) return;
  B.unseen++;
  emit('board:unseen');
  const now = Date.now();
  if (now - B.lastNotice > 25000) {
    B.lastNotice = now;
    toast(`${memberName(mid)} is drawing on the whiteboard`, { timeout: 5000, action: { label: 'Open', onClick: openBoard } });
  }
}

function showCursor(mid, x, y) {
  if (!B.open) return;
  let c = B.cursors.get(mid);
  if (!c) {
    const m = R.members.find((q) => q.mid === mid);
    const node = h('div', { class: 'board-cursor', style: `--hue:${m?.hue ?? 200}` }, h('i'), h('span', null, m?.name || 'Guest'));
    el.cursors.append(node);
    c = { node };
    B.cursors.set(mid, c);
  }
  Object.assign(c, { x, y, at: Date.now() });
  paintCursors();
}

function paintCursors() {
  const now = Date.now();
  for (const [mid, c] of B.cursors) {
    if (now - c.at > 4000 || !R.members.some((m) => m.mid === mid)) { c.node.remove(); B.cursors.delete(mid); continue; }
    c.node.style.transform = `translate(${(c.x / BOARD_W) * B.cssW}px, ${(c.y / BOARD_H) * B.cssH}px)`;
  }
}

// -------------------------------------------------------------------- UI ----
function paintTools() {
  el.tools.querySelectorAll('[data-tool]').forEach((b) => {
    const on_ = b.dataset.tool === B.tool;
    b.classList.toggle('on', on_);
    b.setAttribute('aria-pressed', String(on_));
  });
  el.colors.querySelectorAll('[data-color]').forEach((b) => b.classList.toggle('on', b.dataset.color === B.color));
  el.cv.dataset.tool = B.tool;
  el.sizeOut.style.setProperty('--dot', `${Math.max(4, Math.min(28, B.size))}px`);
  el.sizeOut.style.setProperty('--ink', B.color);
}

function paintRedoState() {
  if (!el.undo) return;
  el.undo.disabled = !R.board.some((s) => s.mid === R.mid && s.done);
  el.redo.disabled = !B.redo.length;
}

function build() {
  if (B.built) return;
  B.built = true;
  const toolBtns = TOOLS.map(([id, ic, label, key]) => h('button', { class: 'icon-btn tool', type: 'button', 'data-tool': id, title: `${label} (${key})`, 'aria-label': label, 'aria-pressed': 'false', onClick: () => { finishText(true); B.tool = id; paintTools(); } }, icon(ic, 22)));
  const colorBtns = COLORS.map((c) => h('button', { class: 'swatch', type: 'button', 'data-color': c, style: `background:${c}`, title: c, 'aria-label': `Colour ${c}`, onClick: () => { B.color = c; if (B.tool === 'eraser') B.tool = 'pen'; paintTools(); } }));
  const custom = h('input', { type: 'color', class: 'swatch-custom', 'aria-label': 'Custom colour', value: '#111111' });
  custom.addEventListener('input', () => { B.color = custom.value; if (B.tool === 'eraser') B.tool = 'pen'; paintTools(); });
  const size = h('input', { type: 'range', min: '1', max: '32', value: String(B.size), 'aria-label': 'Brush size', class: 'board-size' });
  const sizeOut = h('span', { class: 'size-dot', 'aria-hidden': 'true' });
  size.addEventListener('input', () => { B.size = +size.value; paintTools(); });

  el.undo = h('button', { class: 'icon-btn', type: 'button', title: 'Undo (Ctrl+Z)', 'aria-label': 'Undo', onClick: undo }, icon('undo', 20));
  el.redo = h('button', { class: 'icon-btn', type: 'button', title: 'Redo (Ctrl+Shift+Z)', 'aria-label': 'Redo', onClick: redo }, icon('redo', 20));
  el.clear = h('button', { class: 'btn clear-btn', type: 'button', title: 'Clear the board for everyone', onClick: armClear }, icon('trash', 18), h('span', { class: 'lbl' }, 'Clear'));
  const save = h('button', { class: 'icon-btn', type: 'button', title: 'Save as picture', 'aria-label': 'Save as picture', onClick: savePng }, icon('download', 20));
  const close = h('button', { class: 'icon-btn', type: 'button', title: 'Close whiteboard (Esc)', 'aria-label': 'Close whiteboard', onClick: closeBoard }, icon('x', 22));

  el.cv = h('canvas', { class: 'board-canvas', 'aria-label': 'Shared whiteboard. Drawing needs a mouse, finger or pen.', role: 'img' });
  el.cursors = h('div', { class: 'board-cursors' });
  el.paper = h('div', { class: 'board-paper' }, el.cv, el.cursors);
  el.stage = h('div', { class: 'board-stage' }, el.paper);
  el.tools = h('div', { class: 'board-tools', role: 'toolbar', 'aria-label': 'Drawing tools' }, ...toolBtns);
  el.colors = h('div', { class: 'board-colors', role: 'group', 'aria-label': 'Colours' }, ...colorBtns, h('label', { class: 'swatch rainbow', title: 'Custom colour' }, custom));
  el.sizeOut = sizeOut;
  el.size = h('div', { class: 'board-sizebox' }, sizeOut, size);
  el.root = h('section', { id: 'board', class: 'board', hidden: true, role: 'dialog', 'aria-label': 'Whiteboard' },
    h('div', { class: 'board-top' },
      h('strong', { class: 'board-title' }, icon('pencil', 18), 'Whiteboard'),
      h('span', { class: 'muted small board-hint' }, 'Everyone in the room sees what you draw'),
      h('span', { class: 'spacer' }),
      el.undo, el.redo, save, el.clear, close),
    h('div', { class: 'board-body' }, h('div', { class: 'board-side' }, el.tools, el.colors, el.size), el.stage));
  document.body.append(el.root);

  const cv = el.cv;
  cv.addEventListener('pointerdown', begin);
  cv.addEventListener('pointermove', move);
  cv.addEventListener('pointerup', (e) => { if (B.cur && e.pointerId === B.pointer) { flush(); endStroke(); } });
  cv.addEventListener('pointercancel', () => { if (B.cur) { flush(); endStroke(); } });
  cv.addEventListener('contextmenu', (e) => e.preventDefault());
  ro = new ResizeObserver(layout);
  ro.observe(el.stage);
  window.addEventListener('keydown', onKey, true);
  document.addEventListener('visibilitychange', () => { if (document.hidden && B.cur) { flush(); endStroke(); } });
  paintTools();
}

function onKey(e) {
  if (!B.open) return;
  const tag = e.target?.tagName;
  if (e.key === 'Escape') {
    if (B.textBox) return;                       // the text box handles its own Escape
    if (document.querySelector('#modal:not([hidden])')) return;
    e.stopPropagation(); closeBoard(); return;
  }
  if (tag === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'color') return;
  if (tag === 'TEXTAREA') return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); redo(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const t = TOOLS.find(([, , , key]) => key === k);
  if (t) { e.preventDefault(); finishText(true); B.tool = t[0]; paintTools(); }
  else if (k === '[' || k === ']') { B.size = Math.max(1, Math.min(32, B.size + (k === ']' ? 1 : -1) * (B.size > 10 ? 2 : 1))); el.size.querySelector('input').value = String(B.size); paintTools(); }
}

// ------------------------------------------------------------- open / close --
export function openBoard() {
  if (!R.code) return;
  build();
  B.open = true; B.unseen = 0;
  document.body.classList.add('board-open');
  el.root.hidden = false;
  emit('ui:drawer', 'none');
  emit('board:state');
  B.cssW = 0;
  requestAnimationFrame(() => { layout(); B.cacheDirty = true; schedule(); paintRedoState(); el.root.querySelector('.tool.on')?.focus({ preventScroll: true }); });
}

export function closeBoard() {
  if (!B.open) return;
  finishText(true);
  if (B.cur) { flush(); endStroke(); }
  B.open = false;
  document.body.classList.remove('board-open');
  el.root.hidden = true;
  for (const c of B.cursors.values()) c.node.remove();
  B.cursors.clear();
  emit('board:state');
  emit('board:unseen');
  document.getElementById('btnBoard')?.focus({ preventScroll: true });
}

export const toggleBoard = () => (B.open ? closeBoard() : openBoard());

let wired = false;
export function initBoard() {
  if (wired) return;
  wired = true;
  on('room:draw', onDraw);
  on('room:board', () => { B.redo = []; B.cur = null; rebuild(); paintRedoState(); });
  on('room:left', () => {
    if (B.open) closeBoard();
    B.redo = []; B.cur = null; B.unseen = 0; B.cacheDirty = true; cache = null;
    emit('board:unseen');
  });
  on('room:members', () => { if (B.open) paintCursors(); });
}
