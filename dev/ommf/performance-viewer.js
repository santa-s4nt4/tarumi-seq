// The iPad only subscribes. A display reconnect never starts a run or sends a cue.
const status = document.querySelector('#status');
const replyTimeout = 10000;
const renderTimeout = 15000;
let socket, retry, heartbeat, deadline, renderDeadline;
let frame, listener, latest, offset, applied = false;
let retryDelay = 500, pageHidden = false;

function notice(message) {
  status.textContent = message;
  status.hidden = false;
}

function freeze(message) {
  latest = undefined;
  applied = false;
  clearTimeout(renderDeadline);
  renderDeadline = undefined;
  notice(message);
}

function deliver() {
  if (!latest || offset === undefined) return;
  if (!frame) {
    frame = document.createElement('iframe');
    frame.id = 'replica';
    frame.title = '樽見OTO鉄道の運転画面';
    frame.inert = true;
    frame.tabIndex = -1;
    frame.src = '/performance/';
    document.body.append(frame);
  }
  // Start the deadline once. Frequent state packets must not postpone recovery
  // when the iframe failed to load its modules or never finished a render.
  if (renderDeadline === undefined) {
    renderDeadline = setTimeout(() => {
      renderDeadline = undefined;
      listener = undefined;
      applied = false;
      frame.remove();
      frame = undefined;
      notice('地図を再読み込みしています…');
      deliver();
    }, renderTimeout);
  }
  if (!listener) return;
  const callback = listener, current = socket;
  const age = Math.max(0, (performance.now() + offset - latest.at) / 1000);
  callback(latest.state, age, () => {
    if (socket !== current || listener !== callback || !applied) return;
    clearTimeout(renderDeadline);
    renderDeadline = undefined;
    status.hidden = true;
  });
  applied = true;
}

window.__ommfReplica = {
  role: 'viewer',
  get suspended() { return !applied; },
  subscribe(callback) {
    listener = callback;
    deliver();
    return () => {
      if (listener !== callback) return;
      listener = undefined;
      applied = false;
      if (latest && offset !== undefined) {
        notice('地図を読み込んでいます…');
        deliver();
      }
    };
  },
};

function disconnect() {
  const previous = socket;
  socket = undefined;
  clearTimeout(retry);
  clearTimeout(deadline);
  clearInterval(heartbeat);
  offset = undefined;
  previous?.close();
  freeze('Mac に再接続中…');
}

function reconnect() {
  disconnect();
  if (document.hidden || pageHidden) return;
  retry = setTimeout(connect, retryDelay);
  retryDelay = Math.min(5000, retryDelay * 2);
}

function connect() {
  if (socket || pageHidden || document.hidden) return;
  clearTimeout(retry);
  const peer = new WebSocket('ws://' + location.host + '/performance/subscribe');
  socket = peer;
  let pending;
  const samples = [];
  function watchConnection() {
    clearTimeout(deadline);
    deadline = setTimeout(reconnect, replyTimeout);
  }
  function ping() {
    if (pending || socket !== peer || peer.readyState !== WebSocket.OPEN) return;
    pending = { t: Date.now(), sent: performance.now() };
    peer.send(JSON.stringify({ type: 'ping', t: pending.t }));
  }
  watchConnection();
  peer.onopen = () => {
    if (socket !== peer) return;
    ping();
    heartbeat = setInterval(ping, 3000);
  };
  peer.onclose = () => { if (socket === peer) reconnect(); };
  peer.onmessage = ({ data }) => {
    if (socket !== peer) return;
    if (data === 'waiting') return freeze('Macの運転画面を待っています。');
    const update = JSON.parse(data);
    if (update.type === 'pong' && pending && pending.t === update.t && Number.isFinite(update.now)) {
      const received = performance.now(), first = offset === undefined;
      samples.push({ rtt: received - pending.sent, offset: update.now - (received + pending.sent) / 2 });
      if (samples.length > 4) samples.shift();
      offset = samples.reduce((best, next) => next.rtt < best.rtt ? next : best).offset;
      pending = undefined;
      retryDelay = 500;
      watchConnection();
      if (first) deliver();
    } else if (update.type === 'state') {
      latest = update;
      deliver();
    }
  };
}

window.addEventListener('offline', reconnect);
window.addEventListener('online', () => { disconnect(); connect(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) disconnect(); else connect(); });
window.addEventListener('pagehide', () => { pageHidden = true; disconnect(); });
window.addEventListener('pageshow', () => { pageHidden = false; connect(); });
connect();
