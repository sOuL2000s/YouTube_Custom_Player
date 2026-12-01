// Snackbar-style notifications (bottom-left, like YouTube).
import { h } from './util.js';

export function toast(message, { action = null, timeout = 4000 } = {}) {
  const host = document.getElementById('toasts');
  if (!host) return;
  while (host.children.length >= 3) host.firstElementChild.remove();

  let timer;
  const close = () => {
    clearTimeout(timer);
    el.classList.remove('show');
    setTimeout(() => el.remove(), 250);
  };
  const el = h('div', { class: 'toast', role: 'status' },
    h('span', { class: 'toast-msg' }, message),
    action && h('button', { class: 'toast-action', onClick: () => { close(); action.onClick(); } }, action.label));
  host.append(el);
  requestAnimationFrame(() => el.classList.add('show'));
  timer = setTimeout(close, timeout);
  el.addEventListener('mouseenter', () => clearTimeout(timer));
  el.addEventListener('mouseleave', () => { timer = setTimeout(close, 1500); });
  return close;
}
