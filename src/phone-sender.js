import './style.css';
import './gps-tools.css';
import { LiveSession } from './live-session.js';
import { liveRequest } from './live-api.js';
import { createPhoneDiagnostics } from './phone-diagnostics.js';

const params = new URLSearchParams(location.hash.slice(1));
const id = params.get('gps-send'), token = params.get('key');
const valid = /^[a-f0-9-]{36}$/.test(id) && /^[a-f0-9]{64}$/.test(token);
const performanceLink = location.pathname.replace(/\/$/, '').endsWith('/performance/phone');
document.title = 'スマホGPS送信 | 樽見OTO鉄道';
document.body.className = 'gps-sender';
document.body.innerHTML = `<main><span class="loading-logo loading-wordmark" role="img" aria-label="樽見OTO鉄道"></span>
  <h1>スマホGPS送信</h1><p>このスマホの現在地を、連携したPCの画面に送ります。乗車中はこの画面を開いておいてください。</p>
  ${performanceLink ? '<dl class="sender-diagnostics"></dl>' : ''}
  <div class="sender-actions"><button class="primary-button" id="send-gps">GPSを送信する</button>
  ${performanceLink ? '<button type="button" id="reconnect-gps">再接続</button>' : ''}</div>
  <p role="status" id="sender-status"></p></main>`;
const button = document.getElementById('send-gps'), output = document.getElementById('sender-status');
const reconnectButton = document.getElementById('reconnect-gps');
const diagnostics = performanceLink && createPhoneDiagnostics(document.querySelector('.sender-diagnostics'));
const description = document.querySelector('main > p'), defaultDescription = description.textContent;
function showDirection(params) {
  const direction = params.get('direction');
  description.textContent = performanceLink && ['front', 'back'].includes(direction)
    ? (direction === 'front' ? '往路（樽見方面）' : '復路（本巣方面）') + 'の運転画面に、このスマホの現在地を送ります。乗車中はこの画面を開いておいてください。'
    : defaultDescription;
}
showDirection(params);
const resource = (performanceLink ? '/performance/phone-links/' : 'gps-links/') + id;
const requests = new Set();
let heartbeat, pending, joining = performanceLink && valid, closed = !valid;
const activeLinkKey = 'tarumi-performance-phone-sending';
const maxSendAgeMs = 12000;
let resumeWhenVisible = false, retryTimer, joinTimer, latestTimestamp = -Infinity;
let joinController, lastReplyAt = -Infinity, askedToSend = false;
let latestSample, uploadTimeoutMs = 2500, supportsFeedback = false;
try { resumeWhenVisible = performanceLink && valid && sessionStorage.getItem(activeLinkKey) === id; } catch { /* optional */ }
function rememberSending(active) {
  if (!performanceLink) return;
  try {
    if (active) sessionStorage.setItem(activeLinkKey, id);
    else if (sessionStorage.getItem(activeLinkKey) === id) sessionStorage.removeItem(activeLinkKey);
  } catch { /* Foreground resume also works without storage. */ }
}
const retryable = error => !error.status || error.status >= 500;
let clockOffset = 0, bestRoundTrip = Infinity, clockSampleAt = -Infinity, lastReportedTimestamp = -Infinity;
function syncClock(result, sent) {
  if (!performanceLink || !Number.isFinite(result?.serverTime)) return;
  const roundTrip = performance.now() - sent;
  // Periodically refresh even a very good sample as the phone clock drifts.
  if (sent - clockSampleAt < 30000 && roundTrip >= bestRoundTrip) return;
  bestRoundTrip = roundTrip;
  clockSampleAt = sent;
  clockOffset = result.serverTime + roundTrip / 2 - Date.now();
}
const messages = { waiting: '位置情報を取得しています', hidden: '送信を一時停止しました', denied: '位置情報の使用を許可してから、もう一度押してください。',
  insecure: 'スマホの位置情報を使うにはHTTPSで開いてください。', unsupported: 'このブラウザーは位置情報に対応していません。',
  unavailable: '位置情報を取得できません', timeout: 'GPS更新待ち', stopped: '送信を終了しました。' };
const session = new LiveSession({
  sampleIntervalMs: performanceLink ? 1000 : 0,
  onFix(position) {
    const { latitude, longitude, accuracy, speed } = position.coords;
    clearTimeout(retryTimer);
    retryTimer = null;
    latestTimestamp = position.timestamp;
    if (performanceLink) diagnostics.capture(position);
    pending = { timestamp: position.timestamp, body: { latitude, longitude, accuracy, speed: Number.isFinite(speed) && speed >= 0 ? speed : null } };
    if (performanceLink) latestSample = pending;
    flush();
  },
  onStatus(status) {
    if (status === 'waiting' || !session.active) clearTimeout(heartbeat);
    if (status === 'waiting') heartbeat = setTimeout(checkLink, performanceLink ? 1500 : 5000);
    if (performanceLink) {
      if (status === 'waiting') {
        latestTimestamp = lastReportedTimestamp = -Infinity;
        askedToSend = true;
        diagnostics.start();
      } else if (session.active) diagnostics.sensor(messages[status] ?? '測位待ち');
      else diagnostics.stop(messages[status] ?? '再接続中');
      reconnectButton.classList.toggle('primary-button', session.active);
      button.classList.toggle('primary-button', !session.active);
    }
    if (!session.active) {
      latestSample = pending = null;
      clearTimeout(retryTimer);
      retryTimer = null;
      if (status !== 'hidden') { resumeWhenVisible = false; rememberSending(false); }
      for (const request of requests) request.abort();
      requests.clear();
    }
    output.textContent = messages[status] ?? '';
    button.textContent = session.active ? '送信を終了' : 'GPSを送信する';
  },
});
function expired() {
  closed = true;
  cancelJoin();
  session.stop();
  button.disabled = true;
  if (performanceLink) {
    reconnectButton.disabled = true;
    diagnostics.network('連携が終了しました');
  }
  output.textContent = '連携が終了しました。PCで新しいQRコードを開いてください。';
}
async function checkLink() {
  const generation = session.generation;
  const sent = performance.now();
  try {
    if (!performanceLink) await liveRequest(resource, { method: 'HEAD', token });
    else if (!joining && sent - lastReplyAt >= 800) {
      const result = supportsFeedback
        ? await liveRequest(resource + '/status', { token, signal: AbortSignal.timeout(2500) })
        : await liveRequest(resource, { method: 'HEAD', token, signal: AbortSignal.timeout(2500) });
      if (generation === session.generation) acknowledge(result, sent);
    }
  } catch (error) {
    if (session.generation !== generation) return;
    if (error.status === 404) expired();
    else if (performanceLink) diagnostics.network('Macの応答待ち · 同じWi-Fiか確認してください', sent);
  }
  if (session.active && generation === session.generation) heartbeat = setTimeout(checkLink, performanceLink ? 1500 : 5000);
}
function acknowledge(result, sent) {
  syncClock(result, sent);
  if (performanceLink) {
    lastReplyAt = performance.now();
    if (typeof result?.operatorConnected === 'boolean') supportsFeedback = true;
    diagnostics.reply(result, sent, clockOffset);
  }
}
async function flush() {
  if (joining || !session.active || !pending || retryTimer || requests.size >= (performanceLink ? 2 : 1)) return;
  const fix = pending;
  pending = null;
  if (performanceLink && Date.now() - fix.timestamp > maxSendAgeMs) {
    output.textContent = '測位時刻が古いため、新しい測位を待っています。';
    return;
  }
  const generation = session.generation;
  const controller = new AbortController();
  requests.add(controller);
  const timeout = setTimeout(() => controller.abort(), performanceLink ? uploadTimeoutMs : 6000);
  const sent = performance.now();
  try {
    fix.body.timestamp ??= performanceLink ? Math.round(fix.timestamp + clockOffset) : fix.timestamp;
    const result = await liveRequest(resource, { method: 'PUT', token, body: fix.body, signal: controller.signal });
    if (generation !== session.generation) return;
    acknowledge(result, sent);
    if (performanceLink) uploadTimeoutMs = Math.min(6000, Math.max(2500, (performance.now() - sent) * 3));
    if (fix.timestamp >= lastReportedTimestamp) {
      lastReportedTimestamp = fix.timestamp;
      const message = performanceLink ? '最新の測位をMacに送信しました。' : 'PCに送信中 · 測位精度 ±' + Math.round(fix.body.accuracy) + ' m';
      if (output.textContent !== message) output.textContent = message;
    }
  } catch (error) {
    if (generation !== session.generation) return;
    if (performanceLink && controller.signal.aborted) uploadTimeoutMs = Math.min(6000, uploadTimeoutMs * 2);
    if (performanceLink && error.status !== 404) diagnostics.network(error.status === 400 ? '測位の時刻・値をMacが受理できません' : '測位を送信できません · 通信を再確認中', sent);
    if (error.status === 404) expired();
    else if (performanceLink && fix.timestamp === latestTimestamp && retryable(error) && Date.now() - fix.timestamp < maxSendAgeMs) {
      // Keep the capture time. A newer reading supersedes this retry immediately.
      pending = fix;
      output.textContent = '通信が戻るのを待っています · 最新の測位を再送します';
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void flush();
      }, 600);
    } else if (fix.timestamp === latestTimestamp) {
      output.textContent = performanceLink && error.status === 400 ? 'Macが測位の時刻または値を受理できませんでした。' : '送信できませんでした。次の測位を待っています。';
    }
  } finally {
    clearTimeout(timeout);
    requests.delete(controller);
    void flush();
  }
}
button.disabled = closed;
if (reconnectButton) reconnectButton.disabled = closed;
if (performanceLink && closed) diagnostics.network('無効な連携リンク');
output.textContent = valid ? '送信待ち' : '連携リンクが無効です。PCでQRコードを開いてください。';
function cancelJoin() {
  clearTimeout(joinTimer);
  joinTimer = null;
  joinController?.abort();
  joinController = null;
}
async function join() {
  cancelJoin();
  if (closed) return;
  const controller = joinController = new AbortController();
  const timeout = setTimeout(() => controller.abort(), performanceLink ? 3000 : 10000);
  const sent = performance.now();
  try {
    const result = await liveRequest(resource + '/join', { method: 'POST', token, signal: controller.signal }).catch(error => {
      // Older local API versions acknowledge the invitation on the first fix.
      if (!performanceLink && (error.status === 404 || error.status === 405)) return liveRequest(resource, { method: 'HEAD', token });
      throw error;
    });
    if (joinController !== controller) return;
    acknowledge(result, sent);
    if (performanceLink && !session.active && !askedToSend) output.textContent = '送信待ち';
  } catch (error) {
    if (joinController !== controller) return;
    if (error.status === 404) expired();
    else if (performanceLink && !closed && retryable(error)) {
      joining = true;
      output.textContent = 'PCとの接続を再試行しています。';
      diagnostics.network('Macに接続できません · 自動再試行中', sent);
      joinTimer = setTimeout(join, 2000);
    } else output.textContent = 'PCと接続できません。通信状況を確認して再読み込みしてください。';
  } finally {
    clearTimeout(timeout);
    if (joinController === controller && !joinTimer) {
      joining = false;
      resume();
      void flush();
    }
  }
}
if (valid) void join();
window.addEventListener('hashchange', () => {
  const next = new URLSearchParams(location.hash.slice(1));
  if (next.get('gps-send') !== id || next.get('key') !== token) return location.reload();
  showDirection(next);
  if (valid && !closed) void join();
});
button.addEventListener('click', async () => {
  if (!session.active && !closed) { rememberSending(true); void session.start(); return; }
  session.stop();
  cancelJoin();
  if (reconnectButton) reconnectButton.disabled = true;
  closed = true; button.disabled = true;
  try {
    await liveRequest(resource, { method: 'DELETE', token, keepalive: true });
    if (performanceLink) diagnostics.network('連携終了');
  }
  catch (error) {
    if (performanceLink) diagnostics.network(error.status === 404 ? '連携終了' : 'Macの応答待ち');
    if (error.status !== 404) {
      output.textContent = 'GPSを停止しました。通信が戻ったら連携を終了してください。';
      button.textContent = '連携を終了'; button.disabled = false;
    }
  }
});
if (performanceLink) {
  reconnectButton.onclick = () => {
    if (closed) return;
    joining = true;
    bestRoundTrip = Infinity;
    const unsent = latestSample?.timestamp > lastReportedTimestamp && Date.now() - latestSample.timestamp <= maxSendAgeMs ? latestSample : null;
    if (session.active) session.stop('reconnecting');
    output.textContent = 'Macとの接続を確認しています。';
    diagnostics.network('再接続中');
    if (askedToSend) { rememberSending(true); void session.start(); }
    if (session.active && unsent && !(pending?.timestamp >= unsent.timestamp)) {
      latestSample = pending = unsent;
      latestTimestamp = unsent.timestamp;
      diagnostics.capture({ timestamp: unsent.timestamp, coords: unsent.body });
    }
    void join();
  };
  window.addEventListener('online', () => {
    if (closed || document.hidden || !session.active) return;
    clearTimeout(retryTimer);
    retryTimer = null;
    bestRoundTrip = Infinity;
    joining = true;
    void join();
  });
}
function pause() {
  if (!session.active) return;
  resumeWhenVisible = performanceLink;
  session.stop('hidden');
}
function resume() {
  if (!resumeWhenVisible || document.hidden || closed || joining) return;
  resumeWhenVisible = false;
  void session.start();
}
document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); else resume(); });
window.addEventListener('pagehide', pause);
window.addEventListener('pageshow', resume);
