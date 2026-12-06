import { connectShow } from './show-client.js';
import { createProjector } from './show-projector.js';

const role = { '/ommf-front-view': 'front', '/ommf-side-view': 'side', '/ommf-map': 'map' }[location.pathname.replace(/\/$/, '')];
const titles = { front: '正面映像', side: '側面映像', map: '地図' };
document.title = titles[role] + ' · 樽見OTO鉄道';
const stage = document.getElementById('stage');
const notice = document.getElementById('show-notice');
const message = document.getElementById('show-message');
const fullscreen = document.getElementById('show-fullscreen');
const retry = document.getElementById('show-retry');
const startVideo = document.getElementById('show-play');
if (role === 'front') startVideo.textContent = '正面の音声を有効にする';
let projector, map, failure, lastRun, lastNotice;
let opacity = 0;

function brightness(value) {
  if (opacity === value) return;
  opacity = value;
  stage.style.opacity = String(value);
}
function updateNotice(value, { standby, needsGesture, canRetry } = {}) {
  const key = [value, standby, needsGesture, canRetry].join('|');
  if (lastNotice === key) return;
  lastNotice = key;
  message.textContent = value || '';
  notice.hidden = !value;
  document.body.classList.toggle('presenting', !value);
  fullscreen.hidden = !standby || !document.fullscreenEnabled;
  startVideo.hidden = !needsGesture;
  retry.hidden = !canRetry;
}
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else document.documentElement.requestFullscreen?.().catch(() => {});
}
function retryDisplay() {
  if (projector) projector.reload();
  else location.reload();
}
fullscreen.onclick = toggleFullscreen;
retry.onclick = retryDisplay;
startVideo.onclick = () => {
  if (client.state?.status === 'playing') projector?.allowPlayback();
};
window.addEventListener('dblclick', event => { if (!event.target.closest('button')) toggleFullscreen(); });
window.addEventListener('keydown', event => {
  if (role !== 'map' && event.code === 'KeyR' && !event.repeat && !event.metaKey && !event.ctrlKey && !event.altKey) retryDisplay();
});

const client = connectShow(role, { onConnection(connected) {
  if (!connected) {
    brightness(0);
    projector?.pause();
    map?.reset();
    updateNotice('展示サーバーに再接続しています…');
  }
} });

function render(now) {
  requestAnimationFrame(render);
  const state = client.state, t = client.position();
  if (failure || !(projector || map) || !state || t === null) {
    brightness(0);
    updateNotice(failure || (!state ? '展示サーバーに接続しています…' : '表示を準備しています…'), { canRetry: !!failure });
    return;
  }
  const run = [state.sessionId, state.runId, state.loop].join('/');
  if (run !== lastRun) {
    brightness(0);
    map?.reset();
    projector?.realign();
    lastRun = run;
  }
  const ready = projector ? projector.sync(t, state, now) : true;
  const recovering = projector?.recovering;
  const needsGesture = projector?.needsGesture(t, state);
  const standby = state.status === 'stopped';
  let text = '';
  if (needsGesture) text = 'この画面で再生を許可してください。';
  else if (recovering) text = titles[role] + 'を読み込み直しています。';
  else if (standby) text = titles[role] + ' · Mac mini 1での展示開始を待っています。';
  updateNotice(text, { standby, needsGesture, canRetry: recovering });
  if (standby) { brightness(0); return; }
  map?.render(t, { status: state.status });
  const fade = Math.max(0.001, Math.min(state.fadeSeconds, state.duration / 2));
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
    if (!data.mediaAvailable[role]) throw new Error('Mac mini 1の mov/ に' + titles[role] + 'のMP4を配置し、この画面を再読み込みしてください。');
    projector = createProjector(stage, role, data.media[role], titles[role]);
  }
} catch (error) {
  failure = error.message || '展示画面を読み込めません。この画面を再読み込みしてください。';
}
