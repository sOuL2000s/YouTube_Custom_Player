// Voice, camera and screen sharing for rooms (WebRTC, peer to peer).
//
// Everybody who publishes something connects directly to everybody else in the room ("mesh"): audio and video
// never pass through our server, which only relays the small signalling messages (offers / answers / ICE
// candidates) over the room channel. That keeps it free for everybody and private by design.
//
// * Connections are created lazily: nobody is connected until somebody turns a microphone, camera or screen on.
// * Negotiation uses the "perfect negotiation" pattern so that two people starting at the same moment, or
//   changing devices while the other one does too, never deadlock. The member with the smaller id is "polite".
// * Microphone and camera are fully released when switched off (the browser's recording light goes out).
// * No DOM rendering in here except the hidden <audio> elements that actually play what others say; callui.js
//   draws everything people see.
import { emit, on } from './state.js';
import { R, sendRtc, sendMedia, iceServers } from './room.js';
import { store } from './util.js';
import { toast } from './toast.js';

// ------------------------------------------------------------------ state --
export const C = {
  mic: false, cam: false, screen: false,
  speaking: new Set(),          // member ids currently talking (including me)
  level: 0,                     // my own input level 0..1 (for the little meter)
  needsGesture: false,          // the browser blocked audio playback until a click
  micId: store.get('ytp.micId') || '',
  camId: store.get('ytp.camId') || '',
  speakerId: store.get('ytp.speakerId') || '',
  volume: Math.max(0, Math.min(1, Number(store.get('ytp.callVolume', 1)))),
};

const local = { mic: null, cam: null, screenV: null, screenA: null, camStream: null, screenStream: null };
const peers = new Map();        // mid -> Peer
const audioEls = new Map();     // stream id -> <audio>
const polls = { timer: null };
let audioCtx = null;

export const supports = {
  media: () => !!navigator.mediaDevices?.getUserMedia,
  screen: () => !!navigator.mediaDevices?.getDisplayMedia && !/Android|iPhone|iPad/i.test(navigator.userAgent),
  sinkId: () => typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype,
};

const changed = () => emit('call:update');
const myMedia = () => ({
  mic: C.mic, cam: C.cam, screen: C.screen,
  camSid: local.camStream && (C.mic || C.cam) ? local.camStream.id : null,
  screenSid: local.screenStream && C.screen ? local.screenStream.id : null,
});
const announce = () => sendMedia(myMedia());

/** Every remote member's streams, newest information first: { camStream, screenStream } by member id. */
export function remoteStreams(mid) {
  const p = peers.get(mid);
  const media = R.members.find((x) => x.mid === mid)?.media || {};
  const out = { camStream: null, screenStream: null };
  if (!p) return out;
  const rest = [];
  for (const [sid, stream] of p.streams) {
    if (media.screenSid && sid === media.screenSid) out.screenStream = stream;
    else if (media.camSid && sid === media.camSid) out.camStream = stream;
    else rest.push(stream);
  }
  // announcements can arrive a moment after the media itself: until then the first stream is the voice/camera one
  if (!out.camStream) out.camStream = rest.shift() || null;
  if (!out.screenStream && media.screen) out.screenStream = rest.shift() || null;
  return out;
}
export const localStreams = () => ({ camStream: local.camStream, screenStream: local.screenStream });
export const peerState = (mid) => peers.get(mid)?.pc.connectionState || 'none';

// -------------------------------------------------------------- errors ------
function explain(err, what) {
  const n = err?.name || '';
  if (!supports.media() && what !== 'screen') return 'Voice and video need a secure connection (https) and a modern browser.';
  if (n === 'NotAllowedError' || n === 'SecurityError') {
    return what === 'screen' ? 'Screen sharing was cancelled or blocked.' : `Allow ${what === 'cam' ? 'camera' : 'microphone'} access in your browser's address bar, then try again.`;
  }
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return what === 'cam' ? 'No camera was found.' : 'No microphone was found.';
  if (n === 'NotReadableError' || n === 'AbortError') return `Your ${what === 'cam' ? 'camera' : 'microphone'} is being used by another app.`;
  return 'Could not start that. Please try again.';
}

// --------------------------------------------------------------- devices ----
const AUDIO = () => ({ echoCancellation: true, noiseSuppression: true, autoGainControl: true, ...(C.micId ? { deviceId: { ideal: C.micId } } : {}) });
const VIDEO = () => ({ width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24, max: 30 }, ...(C.camId ? { deviceId: { ideal: C.camId } } : {}) });

export async function listDevices() {
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    return {
      mics: all.filter((d) => d.kind === 'audioinput'),
      cams: all.filter((d) => d.kind === 'videoinput'),
      speakers: all.filter((d) => d.kind === 'audiooutput'),
    };
  } catch { return { mics: [], cams: [], speakers: [] }; }
}

export async function chooseMic(id) {
  C.micId = id; store.set('ytp.micId', id);
  if (C.mic) { await stopMic(); await startMic(); }
}
export async function chooseCam(id) {
  C.camId = id; store.set('ytp.camId', id);
  if (C.cam) { await stopCam(); await startCam(); }
}
export function chooseSpeaker(id) {
  C.speakerId = id; store.set('ytp.speakerId', id);
  audioEls.forEach((el) => { try { el.setSinkId?.(id); } catch { /* unsupported */ } });
}
export function setCallVolume(v) {
  C.volume = Math.max(0, Math.min(1, v)); store.set('ytp.callVolume', C.volume);
  audioEls.forEach((el) => { el.volume = C.volume; });
}

// ---------------------------------------------------- local media on/off ----
function ensureCamStream() {
  if (!local.camStream) local.camStream = new MediaStream();
  return local.camStream;
}

export async function startMic() {
  if (C.mic) return true;
  if (!R.code) return false;
  if (!supports.media()) { toast(explain(null, 'mic'), { timeout: 6000 }); return false; }
  try {
    resumeAudio();
    const s = await navigator.mediaDevices.getUserMedia({ audio: AUDIO() });
    const track = s.getAudioTracks()[0];
    track.onended = () => { if (local.mic === track) { stopMic(); toast('Your microphone was disconnected.'); } };
    local.mic = track;
    ensureCamStream().addTrack(track);
    C.mic = true;
    watchLevel('me', ensureCamStream());
    publish('mic', track, local.camStream);
    announce(); changed();
    return true;
  } catch (err) {
    toast(explain(err, 'mic'), { timeout: 7000 });
    return false;
  }
}

export async function stopMic() {
  if (!local.mic) { C.mic = false; return; }
  const track = local.mic;
  local.mic = null; C.mic = false;
  track.onended = null;
  try { local.camStream?.removeTrack(track); } catch { /* ignore */ }
  track.stop();
  unpublish('mic');
  unwatchLevel('me');
  C.speaking.delete(R.mid); C.level = 0;
  announce(); changed();
}

export async function startCam() {
  if (C.cam) return true;
  if (!R.code) return false;
  if (!supports.media()) { toast(explain(null, 'cam'), { timeout: 6000 }); return false; }
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: VIDEO() });
    const track = s.getVideoTracks()[0];
    track.onended = () => { if (local.cam === track) { stopCam(); toast('Your camera was disconnected.'); } };
    local.cam = track;
    ensureCamStream().addTrack(track);
    C.cam = true;
    publish('cam', track, local.camStream);
    announce(); changed();
    return true;
  } catch (err) {
    toast(explain(err, 'cam'), { timeout: 7000 });
    return false;
  }
}

export async function stopCam() {
  if (!local.cam) { C.cam = false; return; }
  const track = local.cam;
  local.cam = null; C.cam = false;
  track.onended = null;
  try { local.camStream?.removeTrack(track); } catch { /* ignore */ }
  track.stop();
  unpublish('cam');
  announce(); changed();
}

export async function startScreen() {
  if (C.screen) return true;
  if (!R.code) return false;
  if (!supports.screen()) { toast('Screen sharing is not available in this browser. Try Chrome, Edge or Firefox on a computer.', { timeout: 6000 }); return false; }
  try {
    const s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15, max: 30 } }, audio: true });
    const v = s.getVideoTracks()[0];
    const a = s.getAudioTracks()[0] || null;
    if (!v) { s.getTracks().forEach((t) => t.stop()); return false; }
    v.onended = () => stopScreen();               // the browser's own "Stop sharing" button
    local.screenV = v; local.screenA = a;
    local.screenStream = new MediaStream([v, ...(a ? [a] : [])]);
    C.screen = true;
    publish('screenV', v, local.screenStream);
    if (a) publish('screenA', a, local.screenStream);
    announce(); changed();
    return true;
  } catch (err) {
    if (err?.name !== 'NotAllowedError') toast(explain(err, 'screen'), { timeout: 6000 });
    return false;
  }
}

export async function stopScreen() {
  if (!C.screen) return;
  C.screen = false;
  for (const t of [local.screenV, local.screenA]) { if (t) { t.onended = null; t.stop(); } }
  unpublish('screenV', true); unpublish('screenA', true);
  local.screenV = local.screenA = local.screenStream = null;
  announce(); changed();
}

export const toggleMic = () => (C.mic ? stopMic() : startMic());
export const toggleCam = () => (C.cam ? stopCam() : startCam());
export const toggleScreen = () => (C.screen ? stopScreen() : startScreen());

// --------------------------------------------------------------- peers ------
class Peer {
  constructor(mid, pc) {
    this.mid = mid;
    this.pc = pc;
    this.polite = R.mid < mid;
    this.makingOffer = false;
    this.ignoreOffer = false;
    this.senders = {};           // 'mic' | 'cam' | 'screenV' | 'screenA' -> RTCRtpSender
    this.streams = new Map();    // remote stream id -> MediaStream
    this.pendingIce = [];
    this.chain = Promise.resolve();
  }
}

function publish(kind, track, stream) {
  for (const p of peers.values()) addTrackTo(p, kind, track, stream);
  connectEveryone();                       // idempotent: reaches the members I am not connected to yet
  tune();
}

function addTrackTo(p, kind, track, stream) {
  const existing = p.senders[kind];
  try {
    if (existing && p.pc.getSenders().includes(existing)) existing.replaceTrack(track).catch(() => {});
    else p.senders[kind] = p.pc.addTrack(track, stream);
  } catch (err) { console.warn('addTrack', err); }
}

function unpublish(kind, remove = false) {
  for (const p of peers.values()) {
    const s = p.senders[kind];
    if (!s) continue;
    try {
      if (remove) { p.pc.removeTrack(s); delete p.senders[kind]; }
      else s.replaceTrack(null).catch(() => {});
    } catch { /* connection already closed */ }
  }
  tune();
}

/** Start connections to everyone in the room (only called once somebody has something to send). */
function connectEveryone() {
  for (const m of R.members) if (m.mid !== R.mid && m.online) ensurePeer(m.mid);
}

async function ensurePeer(mid) {
  let p = peers.get(mid);
  if (p) return p;
  const servers = await iceServers();
  p = peers.get(mid);                                  // another call may have created it while we waited
  if (p) return p;
  const pc = new RTCPeerConnection({ iceServers: servers, bundlePolicy: 'max-bundle' });
  p = new Peer(mid, pc);
  peers.set(mid, p);

  pc.onicecandidate = ({ candidate }) => { sendRtc(mid, 'ice', candidate ? candidate.toJSON() : null); };
  pc.onnegotiationneeded = async () => {
    try {
      p.makingOffer = true;
      await pc.setLocalDescription();
      sendRtc(mid, 'offer', pc.localDescription.toJSON());
    } catch (err) { console.warn('negotiation', err); } finally { p.makingOffer = false; }
  };
  pc.ontrack = (ev) => {
    const stream = ev.streams[0] || new MediaStream([ev.track]);
    p.streams.set(stream.id, stream);
    if (ev.track.kind === 'audio') { attachAudio(stream); watchLevel(mid, stream); }
    stream.onremovetrack = () => { if (!stream.getTracks().length) dropStream(p, stream); changed(); };
    ev.track.onunmute = changed;
    changed();
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') { try { pc.restartIce(); } catch { /* closed */ } }
    changed();
  };
  pc.oniceconnectionstatechange = () => {
    if (pc.iceConnectionState === 'failed') { try { pc.restartIce(); } catch { /* closed */ } }
  };

  // give the new peer everything I am publishing
  if (local.mic) addTrackTo(p, 'mic', local.mic, local.camStream);
  if (local.cam) addTrackTo(p, 'cam', local.cam, local.camStream);
  if (local.screenV) addTrackTo(p, 'screenV', local.screenV, local.screenStream);
  if (local.screenA) addTrackTo(p, 'screenA', local.screenA, local.screenStream);
  tune();
  return p;
}

function dropStream(p, stream) {
  p.streams.delete(stream.id);
  const el = audioEls.get(stream.id);
  if (el) { el.srcObject = null; el.remove(); audioEls.delete(stream.id); }
  unwatchLevel(p.mid + stream.id);
}

function closePeer(mid) {
  const p = peers.get(mid);
  if (!p) return;
  peers.delete(mid);
  for (const stream of [...p.streams.values()]) dropStream(p, stream);
  unwatchLevel(mid);
  C.speaking.delete(mid);
  try { p.pc.onicecandidate = p.pc.onnegotiationneeded = p.pc.ontrack = p.pc.onconnectionstatechange = null; p.pc.close(); } catch { /* ignore */ }
  changed();
}

// ----------------------------------------------------------- signalling -----
/** An offer / answer / candidate from another member. Handled strictly one after the other per peer. */
async function onSignal({ from, kind, data }) {
  if (!R.code || !from || from === R.mid) return;
  const old = peers.get(from);
  // the other side reloaded or crashed: its old connection can never recover, start clean with the new offer
  if (old && kind === 'offer' && ['failed', 'closed'].includes(old.pc.connectionState)) closePeer(from);
  const p = await ensurePeer(from);
  p.chain = p.chain.then(() => handleSignal(p, kind, data)).catch((err) => console.warn('signal', err));
}

async function handleSignal(p, kind, data) {
  const { pc } = p;
  if (kind === 'ice') {
    if (!data) return;                                          // end-of-candidates
    if (!pc.remoteDescription) { p.pendingIce.push(data); return; }
    try { await pc.addIceCandidate(data); } catch (err) { if (!p.ignoreOffer) console.warn('ice', err); }
    return;
  }
  const collision = kind === 'offer' && (p.makingOffer || pc.signalingState !== 'stable');
  p.ignoreOffer = !p.polite && collision;
  if (p.ignoreOffer) return;
  await pc.setRemoteDescription(data);
  for (const c of p.pendingIce.splice(0)) { try { await pc.addIceCandidate(c); } catch { /* stale */ } }
  if (kind === 'offer') {
    await pc.setLocalDescription();
    sendRtc(p.mid, 'answer', pc.localDescription.toJSON());
  }
}

// ----------------------------------------------------- bitrate per peer -----
/** More people means more copies of my video leave my computer: share the budget so everyone's connection survives. */
function tune() {
  const n = Math.max(1, peers.size);
  const camBps = Math.round(Math.max(120e3, 900e3 / Math.sqrt(n)));
  const screenBps = Math.round(Math.max(350e3, 2500e3 / n));
  for (const p of peers.values()) {
    for (const [kind, bps] of [['cam', camBps], ['screenV', screenBps]]) {
      const s = p.senders[kind];
      if (!s?.track) continue;
      try {
        const params = s.getParameters();
        if (!params.encodings?.length) params.encodings = [{}];
        params.encodings[0].maxBitrate = bps;
        s.setParameters(params).catch(() => {});
      } catch { /* not negotiated yet; tuned again on the next change */ }
    }
  }
}

// ------------------------------------------------------- audio playback -----
function attachAudio(stream) {
  if (!stream.getAudioTracks().length || audioEls.has(stream.id)) return;
  const el = document.createElement('audio');
  el.autoplay = true;
  el.playsInline = true;
  el.srcObject = stream;
  el.volume = C.volume;
  if (C.speakerId && el.setSinkId) el.setSinkId(C.speakerId).catch(() => {});
  host().append(el);
  audioEls.set(stream.id, el);
  playAudio(el);
}

function playAudio(el) {
  el.play().then(() => { if (C.needsGesture) { C.needsGesture = false; changed(); } }).catch(() => {
    C.needsGesture = true; changed();
  });
}

/** Called from a click: start everything the browser held back until the person interacted. */
export function enableSound() {
  resumeAudio();
  audioEls.forEach(playAudio);
}

function host() {
  let h = document.getElementById('callAudio');
  if (!h) { h = document.createElement('div'); h.id = 'callAudio'; h.hidden = true; document.body.append(h); }
  return h;
}

// ---------------------------------------------------- who is speaking -------
const watchers = new Map();     // key -> { analyser, buf, mid, on }
function resumeAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch { /* no WebAudio: no speaking indicators, everything else works */ }
}

function watchLevel(key, stream) {
  resumeAudio();
  const mid = key === 'me' ? R.mid : key;
  const id = key === 'me' ? 'me' : key + stream.id;
  if (!audioCtx || watchers.has(id) || !stream.getAudioTracks().length) return;
  try {
    const src = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    watchers.set(id, { analyser, src, buf: new Uint8Array(analyser.fftSize), mid, sid: stream.id, on: false, hold: 0, self: key === 'me' });
    if (!polls.timer) polls.timer = setInterval(pollLevels, 140);
  } catch { /* ignore */ }
}

function unwatchLevel(id) {
  for (const k of [...watchers.keys()]) {
    if (k === id || k.startsWith(id)) {
      const w = watchers.get(k);
      try { w.src.disconnect(); } catch { /* ignore */ }
      watchers.delete(k);
    }
  }
  if (!watchers.size && polls.timer) { clearInterval(polls.timer); polls.timer = null; }
}

function pollLevels() {
  let dirty = false;
  const now = Date.now();
  for (const w of watchers.values()) {
    w.analyser.getByteTimeDomainData(w.buf);
    let sum = 0;
    for (let i = 0; i < w.buf.length; i++) { const v = (w.buf[i] - 128) / 128; sum += v * v; }
    const rms = Math.sqrt(sum / w.buf.length);
    if (w.self) C.level = Math.min(1, rms * 4);
    if (rms > 0.025) w.hold = now + 450;
    // sound that comes from a shared screen (a movie, a video call...) is not "somebody talking"
    const shared = !w.self && R.members.find((x) => x.mid === w.mid)?.media?.screenSid === w.sid;
    const talking = !shared && now < w.hold;
    if (talking !== w.on) {
      w.on = talking;
      if (talking) C.speaking.add(w.mid); else C.speaking.delete(w.mid);
      dirty = true;
    }
  }
  if (dirty) emit('call:speaking');
  emit('call:level');
}

// ------------------------------------------------------------- lifecycle ----
function syncRoster() {
  const here = new Set(R.members.map((m) => m.mid));
  for (const mid of [...peers.keys()]) if (!here.has(mid)) closePeer(mid);
  // somebody new arrived while I am publishing: connect to them
  if (C.mic || C.cam || C.screen) for (const m of R.members) if (m.mid !== R.mid && m.online && !peers.has(m.mid)) ensurePeer(m.mid);
  // after a page reload the server may still list me as talking / sharing: correct it
  const mine = R.members.find((m) => m.mid === R.mid)?.media;
  if (mine && (!!mine.mic !== C.mic || !!mine.cam !== C.cam || !!mine.screen !== C.screen)) announce();
  changed();
}

function teardown() {
  for (const t of [local.mic, local.cam, local.screenV, local.screenA]) { if (t) { t.onended = null; t.stop(); } }
  local.mic = local.cam = local.screenV = local.screenA = local.camStream = local.screenStream = null;
  C.mic = C.cam = C.screen = false;
  C.speaking.clear(); C.level = 0; C.needsGesture = false;
  for (const mid of [...peers.keys()]) closePeer(mid);
  for (const id of [...watchers.keys()]) unwatchLevel(id);
  audioEls.forEach((el) => { el.srcObject = null; el.remove(); });
  audioEls.clear();
  changed();
}

let wired = false;
export function initRtc() {
  if (wired) return;
  wired = true;
  on('room:rtc', onSignal);
  on('room:members', syncRoster);
  on('room:left', teardown);
  // the server forgets what I publish when it restarts or I reconnect: tell it again
  on('room:status', (st) => { if (st === 'live' && (C.mic || C.cam || C.screen)) announce(); });
  window.addEventListener('pagehide', () => { for (const t of [local.mic, local.cam, local.screenV, local.screenA]) t?.stop(); });
}
