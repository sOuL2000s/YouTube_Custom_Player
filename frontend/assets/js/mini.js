// Miniplayer behaviour: drag it to any corner, click it to expand, keep the toggle buttons in sync.
import { $ } from './util.js';
import { S, on, saveSettings } from './state.js';
import { syncShell, openWatchPage, togglePip } from './player.js';

const DRAG_THRESHOLD = 6;      // px of movement before a press turns into a drag

export function initMini() {
  const hit = $('#miniHit');
  const shell = $('#playerShell');
  let press = null;

  hit.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const r = shell.getBoundingClientRect();
    press = { id: e.pointerId, x: e.clientX, y: e.clientY, left: r.left, top: r.top, w: r.width, h: r.height, moved: false };
    try { hit.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });

  hit.addEventListener('pointermove', (e) => {
    if (!press || e.pointerId !== press.id) return;
    const dx = e.clientX - press.x;
    const dy = e.clientY - press.y;
    if (!press.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      press.moved = true;
      S.ui.dragging = true;
      shell.classList.add('dragging');
    }
    const left = Math.min(Math.max(0, press.left + dx), window.innerWidth - press.w);
    const top = Math.min(Math.max(0, press.top + dy), window.innerHeight - press.h);
    Object.assign(shell.style, { left: `${left}px`, top: `${top}px`, right: 'auto', bottom: 'auto' });
  });

  const finish = (e, cancelled) => {
    if (!press || e.pointerId !== press.id) return;
    const { moved } = press;
    try { hit.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    press = null;
    if (moved) {
      const r = shell.getBoundingClientRect();
      const corner = `${r.top + r.height / 2 < window.innerHeight / 2 ? 't' : 'b'}${r.left + r.width / 2 < window.innerWidth / 2 ? 'l' : 'r'}`;
      S.ui.dragging = false;
      shell.classList.remove('dragging');
      saveSettings({ miniCorner: corner });
      syncShell();                                  // clears the inline position; CSS places it in the chosen corner
    } else if (!cancelled) {
      openWatchPage();                              // a plain click expands, like YouTube
    }
  };
  hit.addEventListener('pointerup', (e) => finish(e, false));
  hit.addEventListener('pointercancel', (e) => finish(e, true));
  hit.addEventListener('click', (e) => { if (e.detail === 0) openWatchPage(); });   // keyboard activation (Enter / Space)

  // the "miniplayer" buttons (player bar + watch page) reflect and drive the same state
  $('#btnMini').dataset.pipToggle = '';
  $('#btnMini').addEventListener('click', () => togglePip());
  on('pip', paintPipButtons);
  on('current', paintPipButtons);
  paintPipButtons();
}

/** Every element marked data-pip-toggle shows whether the player is currently popped out. */
export function paintPipButtons() {
  const popped = !!S.ui.pip;
  document.querySelectorAll('[data-pip-toggle]').forEach((b) => {
    b.classList.toggle('on', popped);
    b.setAttribute('aria-pressed', String(popped));
    b.title = popped ? 'Expand player (i)' : 'Miniplayer (i)';
    const label = b.querySelector('.pip-label');
    if (label) label.textContent = popped ? 'Expand' : 'Miniplayer';
    else if (!b.textContent.trim()) b.setAttribute('aria-label', popped ? 'Expand player' : 'Miniplayer');
  });
}
