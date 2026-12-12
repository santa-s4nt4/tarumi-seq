import qrcode from 'qrcode-generator';

const start = document.getElementById('start');
const stop = document.getElementById('stop');
const status = document.getElementById('status');
const address = document.getElementById('address');
const ip = document.documentElement.dataset.lanIp;
if (ip) {
  const url = new URL('/ommf/view/', location.origin);
  url.hostname = ip;
  const link = document.createElement('a');
  link.href = link.textContent = url.href;
  link.target = '_blank'; link.rel = 'noopener';
  address.append(link);
  const qr = qrcode(0, 'M');
  qr.addData(url.href); qr.make();
  const image = document.getElementById('qr');
  image.src = qr.createDataURL(5, 20);
  image.hidden = false;
} else {
  address.textContent = 'PCの配信用LANの接続を確認し、このページを再読み込みしてください。';
}

let session;

function showIdle(message) {
  start.hidden = false;
  stop.hidden = true;
  stop.disabled = false;
  status.textContent = message;
}

start.onclick = () => {
  if (session) return;
  const socket = new WebSocket('ws://' + location.host + '/ommf/publish');
  session = socket;
  let endMessage;
  start.hidden = true;
  stop.hidden = false;
  status.textContent = '展示用ウィンドウを開いています…';

  socket.onmessage = ({ data }) => {
    if (session !== socket || endMessage) return;
    const update = JSON.parse(data);
    if (update.state === 'live') {
      status.textContent = '展示中 · 閲覧端末 ' + update.viewers + ' 台';
    } else if (update.state === 'error') {
      endMessage = update.message;
      status.textContent = endMessage;
      stop.disabled = true;
      socket.close();
    }
  };

  stop.onclick = () => {
    endMessage = '展示を終了しました。';
    stop.disabled = true;
    status.textContent = '展示を終了しています…';
    socket.close();
  };

  socket.onclose = event => {
    if (session !== socket) return;
    session = undefined;
    if (event.code === 4009) endMessage = '別のタブで展示中です。そのタブから展示を終了できます。';
    if (event.code === 1000) endMessage ??= '展示を終了しました。';
    showIdle(endMessage ?? '開発サーバーとの接続が切れました。もう一度「展示を開始」を押してください。');
  };
};

window.addEventListener('pagehide', () => {
  session?.close();
  session = undefined;
  showIdle('展示を終了しました。');
});
