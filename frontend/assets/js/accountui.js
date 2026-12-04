// Account button, menu and the one-time sign-in setup dialog.
import { $, $$, h, icon, store } from './util.js';
import { navigate, route } from './router.js';
import { routes } from './parse.js';
import { toast } from './toast.js';
import { showMenu, avatar } from './ui.js';
import * as auth from './auth.js';

let busy = false;

/** Start the Google sign-in (must run from a click so the browser allows the popup). */
export async function startSignIn() {
  if (busy) return;
  if (!auth.available()) await auth.loadConfig();          // the server may know the client id
  if (!auth.available()) { openSetupDialog(); return; }
  busy = true;
  paint();
  try {
    const user = await auth.signIn();
    const stored = store.get('ytp.name');
    if (!stored || /^Guest \d+$/.test(stored)) store.set('ytp.name', user.name.split(' ')[0].slice(0, 24));
    toast(`Signed in as ${user.name}`, { timeout: 3500 });
  } catch (err) {
    if (err?.code !== 'popup_closed') toast(auth.friendly(err), { timeout: 7000 });
  } finally {
    busy = false;
    paint();
  }
}

export function initAccount() {
  const btn = $('#btnAccount');
  btn.addEventListener('click', () => {
    if (!auth.signedIn() || auth.needsReconnect()) { startSignIn(); return; }
    openAccountMenu(btn);
  });
  auth.onAuth('change', paint);
  auth.onAuth('config', paint);
  paint();
  auth.loadConfig();
}

function paint() {
  const btn = $('#btnAccount');
  if (!btn) return;
  const user = auth.A.user;
  const reconnect = auth.needsReconnect();
  btn.classList.toggle('signed-in', !!user);
  btn.classList.toggle('reconnect', reconnect);
  btn.disabled = busy;
  btn.setAttribute('aria-label', user ? (reconnect ? `Reconnect ${user.name}` : `Account: ${user.name}`) : 'Sign in with Google');
  btn.title = user ? (reconnect ? 'Your Google session ended. Click to reconnect' : user.name) : 'Sign in with Google';
  btn.replaceChildren(...[
    user
      ? (user.picture ? h('img', { class: 'account-img', src: user.picture, alt: '', referrerpolicy: 'no-referrer' }) : avatar(user.name, null, 32))
      : h('span', { class: 'account-icon' }, icon('user', 20)),
    !user && h('span', { class: 'account-label' }, busy ? 'Signing in…' : 'Sign in'),
    reconnect && h('span', { class: 'account-dot', 'aria-hidden': 'true' }),
  ].filter(Boolean));          // (replaceChildren would print a literal "false")
  $$('[data-auth]').forEach((el) => { el.hidden = !user; });
}

function openAccountMenu(anchor) {
  const u = auth.A.user;
  const go = (path) => () => navigate(path);
  showMenu(anchor, [
    { header: true, label: u.name, sub: u.email, avatar: u.picture ? h('img', { class: 'account-img lg', src: u.picture, alt: '', referrerpolicy: 'no-referrer' }) : avatar(u.name, null, 40) },
    '-',
    { icon: 'film', label: 'Your subscriptions feed', onClick: go(routes.feed()) },
    { icon: 'bookmark', label: 'Liked videos', onClick: go(routes.library('liked')) },
    { icon: 'playlist', label: 'Your playlists', onClick: go(routes.library('playlists')) },
    { icon: 'users', label: 'Subscriptions', onClick: go(routes.library('subscriptions')) },
    '-',
    { icon: 'logout', label: 'Sign out', onClick: () => { auth.signOut(); toast('Signed out'); if (['feed', 'library'].includes(route().name)) navigate(routes.home()); } },
  ]);
}

// --------------------------------------------------------- one-time set-up dialog --
function closeDialog() { const m = $('#modal'); m.hidden = true; m.replaceChildren(); m.onkeydown = null; }

function openSetupDialog() {
  const m = $('#modal');
  const origin = location.origin;
  const input = h('input', { class: 'field', type: 'text', placeholder: '1234567890-abc….apps.googleusercontent.com', 'aria-label': 'Google OAuth client ID', autocomplete: 'off', spellcheck: 'false', value: store.get('ytp.gclient') || '' });
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const save = h('button', { class: 'btn btn-primary btn-lg', type: 'button' }, icon('user', 18), 'Save and sign in');
  save.addEventListener('click', () => {
    const v = input.value.trim();
    if (!/^[0-9]+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(v)) {
      error.textContent = 'That does not look like a client ID. It ends in .apps.googleusercontent.com';
      error.hidden = false;
      return;
    }
    auth.setClientId(v);
    closeDialog();
    startSignIn();
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save.click(); } });

  m.replaceChildren(h('div', { class: 'modal-card room-card setup-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Set up Google sign-in' },
    h('div', { class: 'page-head' }, h('h2', null, 'Sign in with Google'),
      h('button', { class: 'icon-btn', 'aria-label': 'Close', onClick: closeDialog }, icon('x', 20))),
    h('p', null, 'Signing in gives you your own subscriptions feed, liked videos and playlists. Google needs this site to be registered once (it is free and takes about five minutes). Whoever runs the site does it once; everybody else just clicks Sign in.'),
    h('ol', { class: 'steps' },
      h('li', null, 'Open ', h('a', { href: 'https://console.cloud.google.com/apis/credentials', target: '_blank', rel: 'noopener' }, 'Google Cloud Console → Credentials'), ' and create a project.'),
      h('li', null, 'Enable ', h('strong', null, 'YouTube Data API v3'), ' (APIs & Services → Library).'),
      h('li', null, 'Set up the OAuth consent screen and add the scope ', h('code', null, 'youtube.readonly'), '.'),
      h('li', null, 'Create credentials → ', h('strong', null, 'OAuth client ID → Web application'), '. Under Authorized JavaScript origins add: ',
        h('button', { class: 'btn small-btn', type: 'button', onClick: () => { navigator.clipboard?.writeText(origin); toast('Copied'); } }, icon('copy', 14), origin)),
      h('li', null, 'Paste the client ID below, or set ', h('code', null, 'GOOGLE_CLIENT_ID'), ' on the server so every visitor gets the button working.')),
    h('label', { class: 'field-label' }, 'Google OAuth client ID', input),
    error,
    h('div', { class: 'room-actions' }, save),
    h('p', { class: 'muted small' }, 'A client ID is public by design, not a secret. It is saved only in this browser. Couchside never sees your Google password and gets read-only access.')));
  m.hidden = false;
  m.onclick = (e) => { if (e.target === m) closeDialog(); };
  m.onkeydown = (e) => { if (e.key === 'Escape') closeDialog(); };
  input.focus();
}
