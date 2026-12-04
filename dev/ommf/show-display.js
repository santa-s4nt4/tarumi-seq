import { connectShow } from './show-client.js';

const role = { '/ommf-front-view': 'front', '/ommf-side-view': 'side', '/ommf-map': 'map' }[location.pathname.replace(/\/$/, '')];
const titles = { front: '正面映像', side: '側面映像', map: '地図' };
document.title = titles[role] + ' · 樽見OTO鉄道';
const stage = document.getElementById('stage');
const notice = document.getElementById('show-notice');
const message = document.getElementById('show-message');
const fullscreen = document.getElementById('show-fullscreen');
const sound = document.getElementById('show-sound');
const startVideo = document.getElementById('show-play');
let video, map, initialized = false, failure, blocked = false, lastRun, lastNotice;
let opacity = 0, needsAlign = true, lastSeek = -Infinity, playRequest;

function brightness(value) {
  if (opacity === value) return;
  opacity = value;
  stage.style.opacity = String(value);
  if (video && !video.muted) video.volume = value;
}
function updateNotice(value, standby = false) {
  const soundEnabled = video && !video.muted;
  const key = [value, standby, soundEnabled, blocked].join('|');
  if (lastNotice === key) return;
  lastNotice = key;
  message.textContent = value || '';
  notice.hidden = !value;
  document.body.classList.toggle('presenting', !value);
  fullscreen.hidden = !standby || !document.fullscreenEnabled;
  sound.hidden = !standby || role !== 'side' || !video;
  sound.textContent = soundEnabled ? '側面映像の音声を消す' : '側面映像の音声を有効にする';
  startVideo.hidden = !blocked;
}
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else document.documentElement.requestFullscreen?.().catch(() => {});
}
function playVideo() {
  if (playRequest || blocked || !video.paused) return;
  playRequest = video.play().catch(error => {
    if (error.name === 'NotAllowedError') {
      blocked = true;
      brightness(0);
      updateNotice('この画面で再生を許可してください。');
    }
  }).finally(() => { playRequest = undefined; });
}
function toggleSound() {
  if (role !== 'side' || !video) return;
  video.muted = !video.muted;
  video.volume = opacity;
  if (!video.muted) {
    blocked = false;
    // Grant this media element user activation before a remote start, even
    // when the operator enables sound during standby.
    playVideo();
  }
}
fullscreen.onclick = toggleFullscreen;
sound.onclick = toggleSound;
startVideo.onclick = () => { blocked = false; playVideo(); };
window.addEventListener('dblclick', event => { if (!event.target.closest('button')) toggleFullscreen(); });
window.addEventListener('keydown', event => {
  if (!event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'm') toggleSound();
});

const client = connectShow(role, { onConnection(connected) {
  if (!connected) {
    brightness(0);
    video?.pause();
    map?.reset();
    needsAlign = true;
    updateNotice('展示サーバーに再接続しています…');
  }
} });

function syncVideo(t, state, now) {
  if (!video || video.readyState < HTMLMediaElement.HAVE_METADATA || !Number.isFinite(video.duration)) return false;
  // The cab MP4 ends earlier than the show and has an audio tail. Hold a
  // decoded final picture there; the side soundtrack plays through its end.
  const end = role === 'front' ? Math.max(0, video.duration - 0.05) : video.duration;
  const target = Math.min(end, Math.max(0, t + (role === 'front' ? state.offset : 0)));
  const shouldPlay = state.status === 'playing' && target < end;
  if (!shouldPlay && !video.paused) video.pause();
  if (video.seeking) return false;
  const delta = target - video.currentTime;
  const largeDrift = Math.abs(delta) > 0.28 && now - lastSeek > 1000;
  const adjustPaused = !shouldPlay && Math.abs(delta) > 0.05;
  if ((needsAlign && Math.abs(delta) > 0.025) || largeDrift || adjustPaused) {
    brightness(0);
    video.currentTime = target;
    lastSeek = now;
    needsAlign = false;
    return false;
  }
  needsAlign = false;
  if (shouldPlay && !blocked) {
    const speed = Math.abs(delta) < 0.025 ? 1 : 1 + Math.max(-0.08, Math.min(0.08, delta * 0.4));
    if (Math.abs(video.playbackRate - speed) > 0.005) video.playbackRate = speed;
    playVideo();
  }
  return !blocked && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
}
function render(now) {
  requestAnimationFrame(render);
  const state = client.state, t = client.position();
  if (failure || !initialized || !state || t === null) {
    brightness(0);
    updateNotice(failure || (!state ? '展示サーバーに接続しています…' : '表示を準備しています…'));
    return;
  }
  const run = [state.sessionId, state.runId, state.loop].join('/');
  if (run !== lastRun) {
    brightness(0);
    map?.reset();
    needsAlign = true;
    lastRun = run;
  }
  if (state.status === 'stopped') {
    if (video) syncVideo(0, state, now);
    brightness(0);
    updateNotice(titles[role] + ' · Mac mini 1での展示開始を待っています。', true);
    return;
  }
  let ready = true;
  if (video) ready = syncVideo(t, state, now);
  else map.render(t, { status: state.status });
  if (blocked) updateNotice('この画面で再生を許可してください。');
  else updateNotice('');
  const fade = Math.max(0.001, state.fadeSeconds);
  brightness(ready ? Math.max(0, Math.min(1, t / fade, (state.duration - t) / fade)) : 0);
}
requestAnimationFrame(render);
try {
  const response = await fetch('/ommf-show/data', { cache: 'no-store' });
  if (!response.ok) throw new Error('Mac mini 1から展示データを読み込めません。');
  const data = await response.json();
  if (role === 'map') {
    const { createShowMap } = await import('./show-map.js');
    map = await createShowMap(stage, data.timeline, data.railway);
  } else {
    if (!data.mediaAvailable[role]) throw new Error('Mac mini 1の mov/ に' + titles[role] + 'のMP4を配置し、このページを再読み込みしてください。');
    video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.setAttribute('aria-label', titles[role]);
    video.addEventListener('error', () => { failure = titles[role] + 'のMP4を読み込めません。Mac mini 1の mov/ を確認して再読み込みしてください。'; });
    video.src = data.media[role];
    stage.append(video);
  }
  initialized = true;
} catch (error) {
  failure = error.message || '展示画面を読み込めません。ページを再読み込みしてください。';
}
