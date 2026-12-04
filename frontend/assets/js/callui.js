// What you see and press during a call: the control dock (mic, camera, screen, reactions, whiteboard, settings),
// the video tiles, the full-size view of a shared screen, flying emoji reactions and the device settings.
// The engines live in rtc.js (calls) and board.js (whiteboard); this file only draws and wires buttons.
import { h, icon } from './util.js';
import { on } from './state.js';
import { R, roomActive, sendReaction } from './room.js';
import {
  C, supports, toggleMic, toggleCam, toggleScreen, remoteStreams, localStreams, listDevices,
  chooseMic, chooseCam, chooseSpeaker, setCallVolume, enableSound, initRtc,
} from './rtc.js';
import { toggleBoard, openBoard, boardOpen, boardUnseen, initBoard } from './board.js';
import { toast } from './toast.js';

const EMOJI = ['👍', '❤️', '😂', '😮', '👏', '🔥', '🎉', '😢'];
const tiles = new Map();           // key -> tile
let ui = null;
let focusKey = null;
let prevScreens = new Map();       // mid -> was sharing
let minimized = false;

const me = () => R.members.find((m) => m.mid === R.mid);
const phone = () => window.matchMedia('(max-width: 700px)').matches;

// ------------------------------------------------------------------ build --
function build() {
  if (ui) return ui;
  const btn = (id, ic, label, onClick) => h('button', { id, class: 'call-btn', type: 'button', 'aria-label': label, title: label, onClick }, icon(ic, 22));
  const mic = btn('btnMic', 'mic', 'Turn microphone on (v)', toggleMic);
  const cam = btn('btnCam', 'video', 'Turn camera on (c)', toggleCam);
  const screen = btn('btnScreen', 'monitor', 'Share your screen', toggleScreen);
  const react = btn('btnReact', 'smile', 'Send a reaction', () => togglePop('react'));
  const board = btn('btnBoard', 'pencil', 'Whiteboard (b)', toggleBoard);
  const gear = btn('btnCallSettings', 'settings', 'Audio and video settings', () => togglePop('settings'));
  const unseen = h('span', { class: 'badge-dot', hidden: true }, '•');
  board.append(unseen);
  screen.hidden = !supports.screen();
  [mic, cam, screen, react, board, gear].forEach((b) => b.setAttribute('aria-pressed', 'false'));

  const reactPop = h('div', { class: 'call-pop react-pop', id: 'reactPop', hidden: true, role: 'menu', 'aria-label': 'Reactions' },
    ...EMOJI.map((e) => h('button', { class: 'emoji', type: 'button', role: 'menuitem', 'aria-label': `React ${e}`, onClick: () => { sendReaction(e); closePops(); } }, e)));

  const micSel = h('select', { class: 'field slim', 'aria-label': 'Microphone', onChange: (e) => chooseMic(e.target.value) });
  const camSel = h('select', { class: 'field slim', 'aria-label': 'Camera', onChange: (e) => chooseCam(e.target.value) });
  const spkSel = h('select', { class: 'field slim', 'aria-label': 'Speakers', onChange: (e) => chooseSpeaker(e.target.value) });
  const vol = h('input', { type: 'range', min: '0', max: '100', value: String(Math.round(C.volume * 100)), 'aria-label': 'Volume of everybody else', onInput: (e) => setCallVolume(+e.target.value / 100) });
  const meter = h('div', { class: 'meter', 'aria-hidden': 'true' }, h('i'));
  const spkRow = h('label', { class: 'field-label' }, 'Speakers', spkSel);
  spkRow.hidden = !supports.sinkId();
  const settingsPop = h('div', { class: 'call-pop settings-pop', id: 'settingsPop', hidden: true, role: 'dialog', 'aria-label': 'Audio and video settings' },
    h('label', { class: 'field-label' }, 'Microphone', micSel),
    h('div', { class: 'meter-row' }, h('span', { class: 'muted small' }, 'Input level'), meter),
    h('label', { class: 'field-label' }, 'Camera', camSel),
    spkRow,
    h('label', { class: 'field-label' }, 'Volume of others', vol),
    h('p', { class: 'muted small' }, 'Tip: wear headphones to avoid echo, especially when you share your screen with sound.'));

  const sound = h('button', { class: 'sound-banner', type: 'button', hidden: true, onClick: () => enableSound() }, icon('volume', 18), 'Tap to hear everyone');
  const dock = h('div', { id: 'callDock', class: 'call-dock', hidden: true, role: 'toolbar', 'aria-label': 'Call controls' },
    sound, h('div', { class: 'dock-row' }, mic, cam, screen, react, board, gear), reactPop, settingsPop);

  const count = h('span', null, 'In call');
  const minBtn = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Hide video tiles', title: 'Hide / show', onClick: () => { minimized = !minimized; stage.classList.toggle('min', minimized); minBtn.replaceChildren(icon(minimized ? 'chevronDown' : 'chevronUp', 18)); } }, icon('chevronUp', 18));
  const list = h('div', { class: 'tile-list' });
  const stage = h('div', { id: 'callStage', class: 'call-stage', hidden: true, 'aria-label': 'People on the call' },
    h('div', { class: 'stage-head' }, count, minBtn), list);

  const fVideo = h('video', { class: 'focus-video', autoplay: true, playsinline: true });
  fVideo.muted = true; fVideo.playsInline = true;
  const fTitle = h('strong', null, '');
  const focus = h('div', { id: 'callFocus', class: 'call-focus', hidden: true, role: 'dialog', 'aria-label': 'Shared screen' },
    h('div', { class: 'focus-top' }, fTitle, h('span', { class: 'spacer' }),
      h('button', { class: 'icon-btn', type: 'button', title: 'Full screen', 'aria-label': 'Full screen', onClick: () => (document.fullscreenElement ? document.exitFullscreen() : fVideo.requestFullscreen?.().catch(() => {})) }, icon('expand', 20)),
      h('button', { class: 'icon-btn', type: 'button', title: 'Close', 'aria-label': 'Close', onClick: () => closeFocus() }, icon('x', 22))),
    fVideo);

  const layer = h('div', { id: 'reactLayer', class: 'react-layer', 'aria-hidden': 'true' });
  document.body.append(dock, stage, focus, layer);
  ui = { mic, cam, screen, react, board, gear, unseen, dock, stage, list, count, focus, fVideo, fTitle, layer, reactPop, settingsPop, micSel, camSel, spkSel, meter, sound, vol };

  document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.call-pop, #btnReact, #btnCallSettings')) closePops(); }, true);
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!ui.focus.hidden) { e.stopPropagation(); closeFocus(); }
    else if (!ui.reactPop.hidden || !ui.settingsPop.hidden) { e.stopPropagation(); closePops(); }
  }, true);
  navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (!ui.settingsPop.hidden) fillDevices(); });
  return ui;
}

// ----------------------------------------------------------------- popups --
function closePops() {
  if (!ui) return;
  ui.reactPop.hidden = ui.settingsPop.hidden = true;
  ui.react.setAttribute('aria-pressed', 'false'); ui.gear.setAttribute('aria-pressed', 'false');
}
function togglePop(which) {
  const pop = which === 'react' ? ui.reactPop : ui.settingsPop;
  const wasOpen = !pop.hidden;
  closePops();
  if (wasOpen) return;
  pop.hidden = false;
  (which === 'react' ? ui.react : ui.gear).setAttribute('aria-pressed', 'true');
  if (which === 'settings') fillDevices();
  else pop.querySelector('button')?.focus();
}

async function fillDevices() {
  const d = await listDevices();
  const fill = (sel, items, current, noun) => {
    sel.replaceChildren(...(items.length ? items : [{ deviceId: '', label: `No ${noun} found` }]).map((x, i) =>
      h('option', { value: x.deviceId, selected: x.deviceId === current || (!current && i === 0) }, x.label || `${noun[0].toUpperCase()}${noun.slice(1)} ${i + 1}`)));
    sel.disabled = !items.length;
  };
  fill(ui.micSel, d.mics, C.micId, 'microphone');
  fill(ui.camSel, d.cams, C.camId, 'camera');
  fill(ui.spkSel, d.speakers, C.speakerId, 'speaker');
  if (d.mics.length && !d.mics[0].label) ui.micSel.title = 'Turn the microphone on once to see device names.';
}

// -------------------------------------------------------------- the dock ----
function paintDock() {
  if (!ui) return;
  const inRoom = roomActive();
  ui.dock.hidden = !inRoom;
  document.body.classList.toggle('in-call-ui', inRoom);
  if (!inRoom) { ui.stage.hidden = true; closePops(); closeFocus(); return; }
  const set = (btn, onState, onIcon, offIcon, onLabel, offLabel) => {
    btn.classList.toggle('on', onState);
    btn.setAttribute('aria-pressed', String(onState));
    btn.setAttribute('aria-label', onState ? onLabel : offLabel);
    btn.title = onState ? onLabel : offLabel;
    btn.replaceChildren(icon(onState ? onIcon : offIcon, 22), ...(btn === ui.board ? [ui.unseen] : []));
  };
  set(ui.mic, C.mic, 'mic', 'micOff', 'Mute microphone (v)', 'Turn microphone on (v)');
  set(ui.cam, C.cam, 'video', 'videoOff', 'Turn camera off (c)', 'Turn camera on (c)');
  set(ui.screen, C.screen, 'monitor', 'monitor', 'Stop sharing your screen', 'Share your screen');
  ui.mic.classList.toggle('muted', !C.mic);
  ui.board.classList.toggle('on', boardOpen());
  ui.board.setAttribute('aria-pressed', String(boardOpen()));
  ui.unseen.hidden = boardUnseen() === 0 || boardOpen();
  ui.sound.hidden = !C.needsGesture;
}

// ------------------------------------------------------------------ tiles ---
function makeTile(key) {
  const video = h('video', { class: 'tile-video', autoplay: true, playsinline: true });
  video.muted = true; video.playsInline = true;
  const avatar = h('span', { class: 'tile-avatar' });
  const name = h('span', { class: 'tile-name' });
  const flags = h('span', { class: 'tile-flags' });
  const node = h('button', { class: 'tile', type: 'button', 'data-key': key }, video, avatar, h('div', { class: 'tile-bar' }, name, flags));
  const t = { key, node, video, avatar, name, flags, hasVideo: false };
  node.addEventListener('click', () => { if (t.hasVideo) openFocus(key); });
  return t;
}

function wanted() {
  const out = [];
  const mine = me();
  const list = R.members.slice().sort((a, b) => (a.mid === R.mid ? -1 : b.mid === R.mid ? 1 : 0));
  for (const m of list) {
    const self = m.mid === R.mid;
    if (!self && !m.online) continue;
    const media = self ? { mic: C.mic, cam: C.cam, screen: C.screen } : (m.media || {});
    if (!media.mic && !media.cam && !media.screen) continue;
    const { camStream, screenStream } = self ? localStreams() : remoteStreams(m.mid);
    const live = (s) => !!s && s.getVideoTracks().some((t) => t.readyState === 'live');
    if (media.screen) out.push({ key: `${m.mid}:s`, m, self, kind: 'screen', stream: screenStream, video: live(screenStream), media });
    if (media.mic || media.cam) out.push({ key: `${m.mid}:c`, m, self, kind: 'cam', stream: camStream, video: !!media.cam && live(camStream), media });
  }
  void mine;
  return out;
}

function reconcile() {
  if (!ui) return;
  if (!roomActive()) return paintDock();
  const want = wanted();
  const keep = new Set(want.map((w) => w.key));
  for (const [key, t] of tiles) if (!keep.has(key)) { t.video.srcObject = null; t.node.remove(); tiles.delete(key); }
  const order = [];
  for (const w of want) {
    let t = tiles.get(w.key);
    if (!t) { t = makeTile(w.key); tiles.set(w.key, t); }
    order.push(t.node);
    const showVideo = w.video && !!w.stream;
    t.hasVideo = showVideo;
    t.node.classList.toggle('mine', w.self);
    t.node.classList.toggle('screen', w.kind === 'screen');
    t.node.classList.toggle('has-video', showVideo);
    t.node.classList.toggle('speaking', w.kind === 'cam' && C.speaking.has(w.m.mid));
    t.node.disabled = !showVideo;
    t.node.title = showVideo ? 'Click to enlarge' : w.m.name;
    t.node.style.setProperty('--hue', w.m.hue);
    t.avatar.textContent = (w.m.name[0] || '?').toUpperCase();
    t.name.textContent = w.kind === 'screen' ? `${w.self ? 'Your' : `${w.m.name}'s`} screen` : (w.self ? `${w.m.name} (you)` : w.m.name);
    t.flags.replaceChildren(...[
      w.kind === 'cam' && !w.media.mic && icon('micOff', 14),
      w.kind === 'cam' && w.m.host && icon('crown', 13)].filter(Boolean));
    if (showVideo) {
      if (t.video.srcObject !== w.stream) { t.video.srcObject = w.stream; t.video.play?.().catch(() => {}); }
    } else if (t.video.srcObject) t.video.srcObject = null;
    if (focusKey === w.key && !showVideo) closeFocus();
  }
  const current = [...ui.list.children];
  if (current.length !== order.length || current.some((n, i) => n !== order[i])) ui.list.append(...order);
  ui.stage.hidden = order.length === 0;
  ui.count.textContent = `In call · ${new Set(want.map((w) => w.m.mid)).size}`;
  paintDock();
}

function paintSpeaking() {
  for (const t of tiles.values()) {
    const mid = t.key.split(':')[0];
    t.node.classList.toggle('speaking', t.key.endsWith(':c') && C.speaking.has(mid));
  }
}

// ------------------------------------------------------------ enlarged view --
function openFocus(key) {
  const t = tiles.get(key);
  if (!t?.hasVideo) return;
  focusKey = key;
  ui.fVideo.srcObject = t.video.srcObject;
  ui.fVideo.play?.().catch(() => {});
  ui.fTitle.textContent = t.name.textContent;
  ui.focus.hidden = false;
  ui.focus.querySelector('button')?.focus();
}
function closeFocus() {
  if (!ui || ui.focus.hidden) { focusKey = null; return; }
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  ui.focus.hidden = true;
  ui.fVideo.srcObject = null;
  focusKey = null;
}

// ---------------------------------------------------------------- reactions --
function floatReaction({ mid, name, emoji }) {
  if (!ui || !roomActive()) return;
  const mine = mid === R.mid;
  const node = h('div', { class: 'react-float', style: `left:${8 + Math.random() * 70}%` },
    h('span', { class: 'react-emoji' }, emoji), h('span', { class: 'react-name' }, mine ? 'You' : name));
  ui.layer.append(node);
  while (ui.layer.children.length > 24) ui.layer.firstElementChild.remove();
  setTimeout(() => node.remove(), 3400);
}

// ------------------------------------------------------------------ notices --
function watchShares() {
  const now = new Map();
  for (const m of R.members) {
    now.set(m.mid, !!m.media?.screen);
    if (m.mid !== R.mid && m.media?.screen && !prevScreens.get(m.mid)) {
      const key = `${m.mid}:s`;
      toast(`${m.name} is sharing their screen`, { timeout: 7000, action: { label: 'Watch', onClick: () => { reconcile(); openFocus(key); } } });
    }
  }
  prevScreens = now;
}

// ---------------------------------------------------------------- shortcuts --
/** v = microphone, c = camera, b = whiteboard. Only while in a room. Returns true when it handled the key. */
export function callKey(k) {
  if (!roomActive()) return false;
  if (k === 'v') { toggleMic(); return true; }
  if (k === 'c') { toggleCam(); return true; }
  if (k === 'b') { toggleBoard(); return true; }
  return false;
}
export { openBoard, boardOpen };

export function initCallUI() {
  initRtc();
  initBoard();
  build();
  on('room:joined', () => { prevScreens = new Map(); reconcile(); });
  on('room:left', () => { for (const t of tiles.values()) { t.video.srcObject = null; t.node.remove(); } tiles.clear(); closePops(); closeFocus(); paintDock(); });
  on('room:members', () => { watchShares(); reconcile(); });
  on('room:status', paintDock);
  on('call:update', reconcile);
  on('call:speaking', paintSpeaking);
  on('call:level', () => { if (ui && !ui.settingsPop.hidden) ui.meter.firstElementChild.style.transform = `scaleX(${C.mic ? C.level : 0})`; });
  on('room:react', floatReaction);
  on('board:state', paintDock);
  on('board:unseen', paintDock);
  paintDock();
}
