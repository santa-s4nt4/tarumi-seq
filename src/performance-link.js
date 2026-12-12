import qrcode from 'qrcode-generator';
import { LIVE_FRESH_MS } from './live-prediction.js';
import { liveRequest } from './live-api.js';
import { PERFORMANCE_GPS_LIMITS } from '../dev/ommf/performance-run.js';

const linksPath = '/performance/phone-links';
const storageKey = 'tarumi-performance-phone-reader';

export function createPerformanceLink({ onFix, onState, direction, onDirection }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'performance-dialog';
  dialog.id = 'performance-qr';
  dialog.setAttribute('aria-labelledby', 'phone-heading');
  dialog.innerHTML = `<h2 id="phone-heading">スマホと連携</h2>
    <p>MacをテザリングにつないでいるiPhoneでQRコードを読み取り、GPS送信を開始してください。</p>
    <fieldset class="performance-direction" id="performance-direction"><legend>進行方向</legend>
      <div class="direction-tabs">
        <button type="button" value="front">往路<span>樽見方面</span></button>
        <button type="button" value="back">復路<span>本巣方面</span></button>
        <button type="button" value="">自動判定</button>
      </div>
    </fieldset>
    <img alt="スマホのGPS送信画面を開くQRコード" hidden>
    <p class="performance-link-status" role="status"></p>
    <button class="performance-retry" hidden>新しいQRコードを作る</button>
    <button class="performance-continue">運転画面へ</button>
    <details class="performance-links"><summary>接続リンク・iPadで見る</summary>
      <a class="sender-link" hidden target="_blank" rel="noopener">スマホ送信画面を開く</a>
      <p>初回は証明書をiPhoneに転送し、インストール後に「設定 → 一般 → 情報 → 証明書信頼設定」で有効にしてください。<br>
        <a href="/performance/phone-ca.crt" download>iPhone用の証明書をダウンロード</a></p>
      <p>iPadの閲覧リンク（有線LAN）</p><input readonly aria-label="iPad閲覧リンク" placeholder="有線LANの接続待ち"><button class="copy-view" disabled>閲覧リンクをコピー</button>
    </details>`;
  document.body.append(dialog);
  dialog.addEventListener('cancel', event => event.preventDefault());
  const $ = selector => dialog.querySelector(selector);
  const choices = dialog.querySelectorAll('.direction-tabs button');
  function markDirection() {
    for (const button of choices) {
      const selected = button.value === direction;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
  }
  markDirection();
  let link, timer, staleTimer, controller, generation = 0, opening = false, openedAt = 0, lastTimestamp = 0, lastReceipt = 0, lastResult;
  let pendingFeedback, feedbackTimer, reporting = false;
  function report(decision, timestamp) {
    pendingFeedback = { decision, timestamp, processedAt: Date.now() };
    if (!reporting && !feedbackTimer) void sendFeedback();
  }
  async function sendFeedback() {
    feedbackTimer = null;
    if (!pendingFeedback || !link || reporting) return;
    const version = generation, body = pendingFeedback;
    pendingFeedback = null;
    reporting = true;
    let delay = 250;
    try {
      await liveRequest(linksPath + '/' + link.id + '/status', { method: 'POST', token: link.reader, body, signal: AbortSignal.timeout(2500) });
    } catch (error) {
      if (version === generation && (!error.status || error.status >= 500)) {
        pendingFeedback ??= body;
        delay = 1000;
      }
    } finally {
      reporting = false;
      if (version === generation || pendingFeedback) feedbackTimer = setTimeout(sendFeedback, delay);
    }
  }
  function status(message, notice = '') {
    const node = $('.performance-link-status');
    if (node.textContent !== message) node.textContent = message;
    onState(message, notice);
  }
  async function refreshViewerLink() {
    let origin;
    try { ({ viewerOrigin: origin } = await liveRequest('/performance/view-origin', { signal: AbortSignal.timeout(3000) })); }
    catch { /* The operator can still pair the iPhone while Ethernet is unavailable. */ }
    $('input').value = origin ? new URL('/performance/view/', origin).href : '';
    $('.copy-view').disabled = !origin;
  }
  function showInvitation({ phoneOrigin, id, writer }) {
    const sender = new URL(import.meta.env.BASE_URL + 'performance/phone/', phoneOrigin);
    const params = new URLSearchParams({ 'gps-send': id, key: writer });
    if (direction) params.set('direction', direction);
    sender.hash = params;
    const qr = qrcode(0, 'M');
    qr.addData(sender.href);
    qr.make();
    $('img').src = qr.createDataURL(5);
    $('img').hidden = false;
    $('.sender-link').href = sender.href;
    $('.sender-link').hidden = false;
  }
  function unavailable(message) {
    $('img').hidden = $('.sender-link').hidden = true;
    $('.performance-retry').hidden = false;
    status(message, 'GPS未接続');
  }
  for (const button of choices) button.onclick = () => {
    if (direction === button.value) return;
    direction = button.value;
    markDirection();
    const result = onDirection(direction);
    if (result) {
      lastResult = result;
      if (lastTimestamp) report(result.decision, lastTimestamp);
      status(result.message, result.notice);
    }
    if (link) showInvitation(link);
  };
  function stopReading() {
    clearTimeout(feedbackTimer);
    feedbackTimer = pendingFeedback = null;
    clearTimeout(timer);
    clearTimeout(staleTimer);
    controller?.abort();
  }
  function receive(result) {
    if (dialog.open && result.joinedAt >= openedAt) dialog.close();
    const position = result.position;
    if (!position) return status('iPhoneのGPS送信を待っています。', 'GPS未受信');
    const now = Date.now(), age = Math.max(0, now - position.timestamp);
    const waiting = () => status('新しいGPS測位を待っています。', 'GPS更新待ち');
    if (position.timestamp < lastTimestamp) return;
    if (position.timestamp > lastTimestamp) {
      lastTimestamp = position.timestamp;
      lastReceipt = now;
      if (age > PERFORMANCE_GPS_LIMITS.maxAgeMs) {
        lastResult = null;
        report('stale', lastTimestamp);
      } else {
        lastResult = onFix(position);
        report(lastResult.decision, lastTimestamp);
      }
    }
    const remaining = Math.min(LIVE_FRESH_MS - (now - lastReceipt), PERFORMANCE_GPS_LIMITS.maxAgeMs - age);
    if (remaining <= 0 || !lastResult) return waiting();
    status(lastResult.message, lastResult.notice);
    clearTimeout(staleTimer);
    staleTimer = setTimeout(waiting, remaining);
  }
  async function listen(current, version) {
    controller = new AbortController();
    let retryMs = 150;
    try {
      const response = await fetch(linksPath + '/' + current.id, { cache: 'no-store', signal: controller.signal,
        headers: { Authorization: 'Bearer ' + current.reader, Accept: 'application/x-ndjson' } });
      if (version !== generation) return;
      if (!response.ok) throw Object.assign(new Error('HTTP ' + response.status), { status: response.status });
      if (response.headers.get('Content-Type')?.includes('application/x-ndjson')) {
        const reader = response.body.getReader(), decoder = new TextDecoder();
        let buffer = '';
        while (version === generation) {
          const { done, value } = await reader.read();
          if (done || version !== generation) break;
          buffer += decoder.decode(value, { stream: true });
          const records = buffer.split('\n');
          buffer = records.pop();
          for (const record of records) if (record) receive(JSON.parse(record));
        }
      } else {
        // Older servers return a single snapshot.
        const result = await response.json();
        if (version === generation) receive(result);
      }
    } catch (error) {
      if (version !== generation) return;
      controller.abort();
      clearTimeout(staleTimer);
      if (error.status === 404 || Date.now() >= current.expiresAt) {
        link = null;
        unavailable('連携が終了しました。新しいQRコードで接続してください。');
        return;
      }
      retryMs = 500;
      status('GPSの接続を再試行しています。', 'GPS通信待ち');
    }
    if (version === generation) timer = setTimeout(() => listen(current, version), retryMs);
  }
  async function open() {
    openedAt = Date.now();
    if (!dialog.open) dialog.showModal();
    if (opening) return;
    void refreshViewerLink();
    opening = true;
    const version = ++generation;
    stopReading();
    $('.performance-retry').hidden = $('img').hidden = $('.sender-link').hidden = true;
    status('QRコードを準備しています。');
    try {
      let reader = link?.reader;
      try { reader ??= sessionStorage.getItem(storageKey); } catch { /* storage optional */ }
      const next = await liveRequest(linksPath, { method: 'POST', token: reader });
      if (version !== generation) return;
      if (next.id !== link?.id) { lastTimestamp = 0; lastResult = null; }
      link = next;
      try { sessionStorage.setItem(storageKey, next.reader); } catch { /* storage optional */ }
      showInvitation(next);
      status('iPhoneで読み取ってください。');
      void listen(next, version);
    } catch (error) {
      if (version === generation) unavailable(error.detail ?? 'QRコードを準備できません。Macの開発サーバーへの接続を確認してください。');
    } finally { opening = false; }
  }
  $('.performance-continue').onclick = () => dialog.close();
  $('.performance-links').addEventListener('toggle', () => { if ($('.performance-links').open) void refreshViewerLink(); });
  $('.performance-retry').onclick = open;
  $('.copy-view').onclick = async () => {
    try { await navigator.clipboard.writeText($('input').value); $('.copy-view').textContent = 'コピーしました'; }
    catch { $('input').select(); $('.copy-view').textContent = '選択したリンクをコピーしてください'; }
  };
  window.addEventListener('pagehide', () => { generation++; stopReading(); });
  window.addEventListener('pageshow', event => {
    if (event.persisted && link) void listen(link, ++generation);
  });
  return { dialog, open };
}
