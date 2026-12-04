// Watch Together - everything you see: the top-bar button, the start/join dialog, the room panel
// (people, invite link, chat) and the page people land on when they open an invite link.
import { $, h, icon, clear, copyText, fmtDuration, thumbFor } from './util.js';
import { S, on, emit } from './state.js';
import { navigate } from './router.js';
import { href, routes } from './parse.js';
import { toast } from './toast.js';
import { openWatchPage } from './player.js';
import { C } from './rtc.js';
import {
  R, roomActive, isHost, myName, createRoom, joinRoom, leaveRoom, restoreSession, roomInfo, sendChat, setLocked,
  makeHost, renameMe, inviteLink, memberName,
} from './room.js';

export { roomActive };

let unread = 0;
let built = false;

const isPhone = () => window.matchMedia('(max-width: 700px)').matches;
const drawer = () => $('#roomDrawer');
const drawerOpen = () => !drawer().hidden;
const announce = (text) => { const el = $('#liveAnnounce'); if (el) el.textContent = text; };

// -------------------------------------------------------------------- init --
export function initRoomUI() {
  on('room:status', () => { paintButton(); paintStatus(); });
  on('room:members', () => { paintButton(); if (built) { paintPeople(); paintSettings(); } });
  on('room:joined', () => { buildDrawer(); paintButton(); relabelQueue(); });
  on('room:left', () => { closeDrawer(); built = false; unread = 0; drawer().replaceChildren(); paintButton(); relabelQueue(); });
  on('room:chat', (m) => { if (built && m) appendChat(m); });
  on('room:notice', (n) => {
    if (built) appendNotice(n.text);
    if (!drawerOpen()) toast(n.text, { timeout: 2600 });
  });
  on('room:action', onRemoteAction);
  on('call:update', () => { if (built) paintPeople(); });
  on('call:speaking', () => { if (built) paintPeople(); });
  on('ui:drawer', (name) => { if (name !== 'room') closeDrawer(); });
  initSheets();
  paintButton();
  restoreSession().then((ok) => { if (ok) toast(`Back in room ${R.code}`, { timeout: 2500 }); });
}

function relabelQueue() {
  const h2 = document.querySelector('#queueDrawer .page-head h2');
  if (h2) h2.textContent = roomActive() ? 'Room queue' : 'Queue';
}

function paintButton() {
  const btn = $('#btnRoom');
  const count = $('#roomCount');
  const inRoom = roomActive();
  btn.classList.toggle('active', inRoom);
  btn.classList.toggle('has-unread', unread > 0);
  btn.setAttribute('aria-label', inRoom ? `Watch together, room ${R.code}, ${R.members.length} people` : 'Watch together');
  const label = btn.querySelector('.room-btn-label');
  label.textContent = inRoom ? R.code : 'Watch together';
  count.hidden = !inRoom;
  count.textContent = String(R.members.length || 1);
  count.classList.toggle('offline', R.status === 'reconnecting');
}

// --------------------------------------------------------- start / join dialog --
/** The button / "w" key: open (or close) the room panel if you are in a room, otherwise the start-or-join dialog. */
export function openRoomDialog({ code = '' } = {}) {
  if (roomActive()) { toggleDrawer(); return; }       // the button is a real toggle: tap again to close
  const m = $('#modal');
  const nameInput = h('input', { class: 'field', type: 'text', maxlength: '24', value: myName(), 'aria-label': 'Your name', autocomplete: 'nickname' });
  const codeInput = h('input', { class: 'field code-field', type: 'text', maxlength: '12', placeholder: 'ROOM CODE', value: code, 'aria-label': 'Room code', autocapitalize: 'characters', spellcheck: 'false', autocomplete: 'off' });
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const startBtn = h('button', { class: 'btn btn-primary btn-lg', type: 'button' }, icon('users', 18), 'Start a room');
  const joinBtn = h('button', { class: 'btn btn-lg', type: 'button' }, 'Join');

  const fail = (err) => { error.textContent = err?.message || 'Something went wrong.'; error.hidden = false; };
  const busy = (on_) => { [startBtn, joinBtn].forEach((b) => { b.disabled = on_; }); };
  const done = async (fn) => {
    error.hidden = true;
    busy(true);
    try { const joined = await fn(); closeModal(); if (joined !== 'joined') openDrawer(); }
    catch (err) { fail(err); }
    finally { busy(false); }
  };

  startBtn.addEventListener('click', () => done(async () => {
    const created = await createRoom(nameInput.value);
    const link = inviteLink(created);
    const copied = await copyText(link);
    toast(copied ? `Room ${created} is open. Invite link copied.` : `Room ${created} is open.`, { timeout: 4500 });
  }));
  const doJoin = () => done(async () => {
    const wanted = codeInput.value.replace(/[^A-Za-z0-9]/g, '');
    if (wanted.length < 4) throw new Error('Type the room code your friend gave you.');
    await joinRoom(wanted, nameInput.value);
    afterJoin();
    return 'joined';          // afterJoin() decides whether the panel opens (not on phones: it would hide the video)
  });
  joinBtn.addEventListener('click', doJoin);
  codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doJoin(); } });
  codeInput.addEventListener('input', () => { codeInput.value = codeInput.value.toUpperCase(); });
  // pasting a whole invite link works too
  codeInput.addEventListener('paste', (e) => {
    const t = (e.clipboardData?.getData('text') || '').match(/room\/([A-Za-z0-9]{4,12})/);
    if (t) { e.preventDefault(); codeInput.value = t[1].toUpperCase(); }
  });

  m.replaceChildren(h('div', { class: 'modal-card room-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Watch together' },
    h('div', { class: 'page-head' }, h('h2', null, 'Watch together'), h('button', { class: 'icon-btn', 'aria-label': 'Close', onClick: closeModal }, icon('x', 20))),
    h('p', { class: 'muted' }, 'Watch the same video at the same moment as your friends — and talk, show your camera or screen, and sketch on a shared whiteboard while you do. Anyone with the link can join: free, no account.'),
    h('label', { class: 'field-label' }, 'Your name', nameInput),
    h('div', { class: 'room-actions' }, startBtn),
    S.current?.id && h('p', { class: 'muted small' }, `"${S.current.title || 'The video you are watching'}" comes along as the first video.`),
    h('div', { class: 'or-line' }, h('span', null, 'or join a room')),
    h('div', { class: 'join-row' }, codeInput, joinBtn),
    error));
  m.hidden = false;
  m.onclick = (e) => { if (e.target === m) closeModal(); };
  m.onkeydown = (e) => { if (e.key === 'Escape') closeModal(); };
  nameInput.select();
}

function closeModal() { const m = $('#modal'); m.hidden = true; m.replaceChildren(); m.onkeydown = null; }

/** After joining somebody else's room: show what they are watching. */
function afterJoin() {
  if (isPhone()) toast(`You joined room ${R.code}. Tap the room button for people and chat.`, { timeout: 4500 });
  else openDrawer();
  if (R.state?.video && S.current?.id) { if (S.ui.route === 'room') openWatchPage(); }
  else if (S.ui.route === 'room') { navigate(href(routes.home())); toast('Pick a video — it starts for everybody in the room.', { timeout: 4500 }); }
}

// ----------------------------------------------------------------- the panel --
export function openDrawer() {
  if (!roomActive()) return;
  buildDrawer();
  emit('ui:drawer', 'room');
  drawer().hidden = false;
  unread = 0;
  paintButton();
  $('#btnRoom').setAttribute('aria-expanded', 'true');
  const list = $('#roomChatList');
  if (list) list.scrollTop = list.scrollHeight;
}
export function closeDrawer() {
  const d = drawer();
  if (!d || d.hidden) return;
  d.hidden = true;
  $('#btnRoom').setAttribute('aria-expanded', 'false');
}
export const toggleDrawer = () => (drawerOpen() ? closeDrawer() : openDrawer());

function buildDrawer() {
  if (built || !roomActive()) return;
  built = true;
  const d = drawer();
  const nameInput = h('input', { class: 'field slim', type: 'text', maxlength: '24', value: R.name, 'aria-label': 'Your name' });
  nameInput.addEventListener('change', () => { renameMe(nameInput.value); nameInput.value = R.name; });
  const chatInput = h('input', { class: 'field', type: 'text', id: 'roomChatInput', maxlength: '500', placeholder: 'Say something…', 'aria-label': 'Message', autocomplete: 'off' });
  const form = h('form', { class: 'chat-form' }, chatInput, h('button', { class: 'icon-btn send', type: 'submit', 'aria-label': 'Send', title: 'Send' }, icon('send', 20)));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const t = chatInput.value.trim();
    if (!t) return;
    chatInput.value = '';
    sendChat(t);
  });

  d.replaceChildren(
    h('div', { class: 'page-head' }, h('h2', null, 'Watch together'),
      h('button', { class: 'icon-btn', 'aria-label': 'Close panel', onClick: closeDrawer }, icon('x', 20))),
    h('div', { class: 'room-status', id: 'roomStatus' }),
    h('div', { class: 'invite' },
      h('div', { class: 'invite-code', title: 'Room code' }, R.code),
      h('button', { class: 'btn', onClick: copyInvite }, icon('copy', 18), 'Copy invite link'),
      navigator.share && h('button', { class: 'btn', onClick: shareInvite }, icon('share', 18), 'Share')),
    h('p', { class: 'muted small' }, 'Anyone who opens the link joins instantly. Share the code ', h('strong', null, R.code), ' if they prefer typing it.'),
    h('p', { class: 'muted small call-hint' }, icon('mic', 14), ' Use the bar at the bottom of the screen to talk, turn on your camera, share your screen, react or open the whiteboard.'),
    h('h3', { class: 'drawer-sub' }, 'People'),
    h('div', { id: 'roomPeople', class: 'people' }),
    h('div', { id: 'roomSettings', class: 'room-settings' }),
    h('label', { class: 'field-label inline' }, 'Your name', nameInput),
    h('h3', { class: 'drawer-sub' }, 'Chat'),
    h('div', { id: 'roomChatList', class: 'chat-list', 'aria-live': 'polite' }),
    form,
    h('button', { class: 'btn leave', onClick: confirmLeave }, icon('logout', 18), 'Leave room'));
  paintStatus();
  paintPeople();
  paintSettings();
  R.chat.forEach((m) => appendChat(m, true));
}

const STATUS_TEXT = {
  connecting: ['Connecting…', 'warn'],
  live: ['Connected — everyone is in sync', 'ok'],
  reconnecting: ['Connection lost — reconnecting…', 'bad'],
  idle: ['', ''],
};
function paintStatus() {
  const el = $('#roomStatus');
  if (!el) return;
  const [text, cls] = STATUS_TEXT[R.status] || STATUS_TEXT.idle;
  el.className = `room-status ${cls}`;
  el.replaceChildren(h('span', { class: 'dot' }), text);
}

function personRow(m) {
  const me = m.mid === R.mid;
  const media = me ? { mic: C.mic, cam: C.cam, screen: C.screen } : (m.media || {});
  const talking = C.speaking.has(m.mid);
  const badges = [media.screen && icon('monitor', 16), media.cam && icon('video', 16), (media.mic || media.cam || media.screen) && !media.mic && icon('micOff', 16), media.mic && icon('mic', 16)].filter(Boolean);
  return h('div', { class: `person${m.online ? '' : ' away'}${talking ? ' talking' : ''}` },
    h('span', { class: 'avatar', style: `width:32px;height:32px;font-size:14px;background:hsl(${m.hue} 45% 40%)` }, (m.name[0] || '?').toUpperCase()),
    h('div', { class: 'person-text' },
      h('strong', null, m.name, me && h('span', { class: 'muted' }, ' (you)')),
      h('span', { class: 'muted small' }, !m.online ? 'Reconnecting…' : talking ? 'Talking…' : (m.host ? 'Host' : 'Watching'))),
    badges.length > 0 && h('span', { class: 'person-media', title: 'On the call' }, ...badges),
    m.host && h('span', { class: 'host-badge', title: 'Host' }, icon('crown', 16)),
    isHost() && !me && m.online && h('button', { class: 'link-btn small', onClick: () => makeHost(m.mid) }, 'Make host'));
}
function paintPeople() {
  const box = $('#roomPeople');
  if (!box) return;
  box.replaceChildren(...R.members.map(personRow));
}

function paintSettings() {
  const box = $('#roomSettings');
  if (!box) return;
  if (isHost()) {
    const cb = h('input', { type: 'checkbox', checked: R.locked, onChange: (e) => setLocked(e.target.checked) });
    box.replaceChildren(h('label', { class: 'toggle' }, cb, icon(R.locked ? 'lock' : 'unlock', 16), 'Only the host can control playback'));
  } else {
    box.replaceChildren(R.locked
      ? h('p', { class: 'muted small' }, icon('lock', 14), ' Only the host can control playback in this room.')
      : h('p', { class: 'muted small' }, 'Everyone in the room can play, pause, seek and pick videos.'));
  }
}

// ---- chat
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function appendChat(m, silent = false) {
  const list = $('#roomChatList');
  if (!list) return;
  const stick = list.scrollTop + list.clientHeight >= list.scrollHeight - 40;
  const mine = m.mid === R.mid;
  list.append(h('div', { class: `chat-msg${mine ? ' mine' : ''}` },
    h('div', { class: 'chat-head' }, h('strong', { style: `color:hsl(${m.hue} 70% 62%)` }, mine ? 'You' : m.name), h('span', { class: 'muted small' }, clock(m.at))),
    h('div', { class: 'chat-text' }, m.text)));               // text node: whatever people type can never become markup
  if (stick || mine) list.scrollTop = list.scrollHeight;
  if (!silent && !drawerOpen() && !mine) { unread++; paintButton(); toast(`${m.name}: ${m.text.slice(0, 80)}`, { timeout: 3500, action: { label: 'Open', onClick: openDrawer } }); }
}
function appendNotice(text) {
  const list = $('#roomChatList');
  if (!list) return;
  list.append(h('div', { class: 'chat-notice' }, text));
  list.scrollTop = list.scrollHeight;
  announce(text);
}

async function copyInvite() {
  const ok = await copyText(inviteLink());
  toast(ok ? 'Invite link copied' : `Share this link: ${inviteLink()}`, { timeout: ok ? 2500 : 8000 });
}
async function shareInvite() {
  try { await navigator.share({ title: 'Watch together', text: 'Join my watch party', url: inviteLink() }); } catch { /* cancelled */ }
}
async function confirmLeave() {
  await leaveRoom();
  toast('You left the room.');
}

// What others do, as a quiet toast ("Sam paused", "Mia started …").
function onRemoteAction({ by, kind, state }) {
  const who = memberName(by);
  const pos = fmtDuration(state.pos || 0);
  const say = {
    pause: `${who} paused`, play: `${who} pressed play`, seek: `${who} jumped to ${pos}`,
    rate: `${who} set the speed to ${state.rate}×`,
    load: state.video ? `${who} started “${(state.video.title || 'a video').slice(0, 60)}”` : '',
    ended: '',
  }[kind];
  if (!say) return;
  toast(say, { timeout: 2200, action: kind === 'load' && S.ui.route !== 'watch' ? { label: 'Open', onClick: openWatchPage } : null });
}

// ------------------------------------------------------------ invite landing --
const view = () => $('#view');

export function renderRoom({ segs }) {
  const code = String(segs[1] || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (!code) { navigate('/', { replace: true }); return null; }
  if (roomActive() && R.code === code) {
    if (R.state?.video) { openWatchPage(); } else { navigate('/', { replace: true }); openDrawer(); }
    return null;
  }

  const card = h('div', { class: 'invite-card' }, h('div', { class: 'spinner' }), h('p', { class: 'muted' }, `Looking for room ${code}…`));
  clear(view());
  view().append(h('div', { class: 'invite-page' }, card));
  let dead = false;

  const nameInput = h('input', { class: 'field', type: 'text', maxlength: '24', value: myName(), 'aria-label': 'Your name', autocomplete: 'nickname' });
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const joinBtn = h('button', { class: 'btn btn-primary btn-lg', type: 'button' }, icon('users', 18), 'Join the room');

  const join = async () => {
    error.hidden = true;
    joinBtn.disabled = true;
    try { await joinRoom(code, nameInput.value); afterJoin(); }
    catch (err) { error.textContent = err.message || 'Could not join.'; error.hidden = false; joinBtn.disabled = false; }
  };
  joinBtn.addEventListener('click', join);
  nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });

  roomInfo(code).then((info) => {
    if (dead) return;
    if (!info.exists) {
      card.replaceChildren(icon('alert', 40), h('h2', null, 'This room is not open any more'),
        h('p', { class: 'muted' }, `Room ${code} has ended or the code is wrong. Ask your friend for a fresh link, or start your own room.`),
        h('button', { class: 'btn btn-primary', onClick: () => { navigate('/'); openRoomDialog(); } }, 'Start a room'));
      return;
    }
    const v = info.video;
    card.replaceChildren(...[
      h('h2', null, 'You are invited to watch together'),
      h('p', { class: 'muted' }, `Room ${code} · ${info.online || info.members} ${(info.online || info.members) === 1 ? 'person' : 'people'} here`),
      v && h('div', { class: 'invite-video' },
        h('img', { src: v.thumbnail || thumbFor(v.id), alt: '', referrerpolicy: 'no-referrer' }),
        h('div', null, h('strong', null, v.title || 'A video'), h('div', { class: 'muted' }, info.playing ? 'Playing now' : 'Paused'))),
      h('label', { class: 'field-label' }, 'Your name', nameInput),
      joinBtn, error,
      h('p', { class: 'muted small' }, 'Free. No account needed. Talk, share your camera or screen and sketch together once you are in.')].filter(Boolean));
    nameInput.select();
  }).catch((err) => {
    if (dead) return;
    card.replaceChildren(icon('alert', 40), h('h2', null, "Couldn't reach the server"), h('p', { class: 'muted' }, err.message || ''),
      h('button', { class: 'btn btn-primary', onClick: () => navigate(`/room/${code}`) }, 'Try again'));
  });
  return () => { dead = true; };
}


// ------------------------------------------------------- phone bottom sheets --
// On phones both drawers are bottom sheets: a dimmed backdrop you can tap, a grab handle you can swipe down.
function initSheets() {
  const scrim = $('#drawerScrim');
  const sheets = [$('#roomDrawer'), $('#queueDrawer')];
  const paint = () => document.body.classList.toggle('sheet-open', sheets.some((d) => d && !d.hidden));
  const mo = new MutationObserver(paint);
  sheets.forEach((d) => d && mo.observe(d, { attributes: true, attributeFilter: ['hidden'] }));
  scrim?.addEventListener('click', () => emit('ui:drawer', 'none'));
  sheets.forEach((d) => {
    if (!d) return;
    let y0 = null;
    d.addEventListener('touchstart', (e) => {
      const head = e.target.closest('.page-head, .sheet-handle');
      y0 = head && d.scrollTop <= 0 ? e.touches[0].clientY : null;
    }, { passive: true });
    d.addEventListener('touchmove', (e) => {
      if (y0 == null) return;
      const dy = e.touches[0].clientY - y0;
      d.style.transform = dy > 0 ? `translateY(${dy}px)` : '';
    }, { passive: true });
    d.addEventListener('touchend', (e) => {
      if (y0 == null) return;
      const dy = (e.changedTouches[0]?.clientY ?? y0) - y0;
      y0 = null;
      d.style.transform = '';
      if (dy > 70) emit('ui:drawer', 'none');
    }, { passive: true });
  });
  paint();
}
