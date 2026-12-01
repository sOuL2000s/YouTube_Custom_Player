// "Server is waking up" overlay (free hosting cold-starts) with a tiny game to pass the time.
import { $, h, icon, store } from './util.js';
import { onBackend, backend, ensureBackend } from './api.js';

let overlay, shownAt = 0, game = null;

export function initWakeup() {
  overlay = $('#wakeOverlay');
  onBackend(({ phase, elapsed }) => {
    if (phase === 'live') return hide();
    if (phase === 'failed') return paint({ failed: true });
    if (phase === 'waking') {
      // only bother the user when it's actually slow
      if ((elapsed || 0) >= 3 || overlay.hidden === false) paint({ elapsed });
    }
  });
}

function hide() {
  stopGame();
  overlay.hidden = true;
  overlay.replaceChildren();
}

function paint({ failed = false, elapsed = 0 } = {}) {
  if (overlay.hidden) { overlay.hidden = false; shownAt = Date.now(); build(); }
  const t = overlay.querySelector('.wake-title');
  const s = overlay.querySelector('.wake-sub');
  const r = overlay.querySelector('.wake-retry');
  if (failed) {
    t.textContent = "Couldn't reach the server";
    s.textContent = 'It may be down or blocked. You can retry, or keep browsing saved items.';
    r.hidden = false;
  } else {
    t.textContent = 'Waking up the server…';
    s.textContent = `Free hosting sleeps when idle — this usually takes 30–60 seconds (${elapsed}s so far).`;
    r.hidden = true;
  }
}

function build() {
  overlay.replaceChildren(h('div', { class: 'wake-card', role: 'dialog', 'aria-live': 'polite', 'aria-label': 'Server starting' },
    h('div', { class: 'spinner' }),
    h('h2', { class: 'wake-title' }), h('p', { class: 'wake-sub muted' }),
    h('div', { class: 'ov-actions' },
      h('button', { class: 'btn btn-primary wake-retry', hidden: true, onClick: () => { ensureBackend(); } }, 'Retry'),
      h('button', { class: 'btn', onClick: hide }, 'Dismiss')),
    h('div', { class: 'wake-game' }, h('div', { class: 'wake-game-bar' }, h('span', null, 'Pass the time: catch the dots'), h('strong', { class: 'wake-score' }, '0')),
      h('div', { class: 'wake-field' }))));
  startGame();
}

function startGame() {
  const field = overlay.querySelector('.wake-field');
  const scoreEl = overlay.querySelector('.wake-score');
  let score = 0;
  const best = store.get('ytp.wakeBest', 0);
  const dot = h('button', { class: 'wake-dot', 'aria-label': 'Catch the dot' });
  const move = () => {
    const w = field.clientWidth - 36, hgt = field.clientHeight - 36;
    dot.style.transform = `translate(${Math.random() * Math.max(0, w)}px, ${Math.random() * Math.max(0, hgt)}px)`;
  };
  dot.addEventListener('click', () => {
    score++;
    scoreEl.textContent = score > best ? `${score} (new best!)` : `${score}`;
    if (score > best) store.set('ytp.wakeBest', score);
    move();
  });
  field.append(dot);
  requestAnimationFrame(move);
  game = setInterval(move, 1400);
}

function stopGame() { clearInterval(game); game = null; }
