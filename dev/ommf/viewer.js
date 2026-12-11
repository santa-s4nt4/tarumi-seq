const performanceView = location.pathname.replace(/\/$/, '') === '/performance/view';
const video = document.getElementById('screen');
const status = document.getElementById('status');
const play = document.getElementById('play');
let socket, player, retry;
let mode, replica, listener, latest, serverEpochOffset, pingTimer;

function deliverNativeState() {
  if (!listener || !latest || serverEpochOffset === undefined) return;
  const elapsed = (performance.now() + serverEpochOffset - latest.at) / 1000;
  listener(latest.state, Math.max(0, elapsed));
}

// Installed before the same-origin child loads its ordinary railway UI. The
// latest snapshot is replayed after its timetable and map have initialized.
window.__ommfReplica = {
  role: 'viewer',
  subscribe(callback) {
    listener = callback;
    deliverNativeState();
    return () => { if (listener === callback) listener = undefined; };
  },
};

function removeReplica() {
  latest = listener = undefined;
  replica?.remove();
  replica = undefined;
}

function showState(update) {
  const nextMode = update.state.mode;
  if (nextMode === 'video') {
    if (mode !== 'video') {
      if (replica) {
        replica.hidden = true;
        latest = update;
        deliverNativeState(); // Suspend the native app while retaining its loaded map.
      }
      clearPlayer('車窓映像を読み込んでいます…');
    }
  } else {
    latest = update;
    if (!replica || mode === 'video') {
      clearPlayer('');
      status.hidden = true;
    }
    if (!replica) {
      replica = document.createElement('iframe');
      replica.id = 'replica';
      replica.title = '樽見OTO鉄道の展示画面';
      replica.setAttribute('inert', '');
      replica.tabIndex = -1;
      replica.src = performanceView ? '/performance/' : '/';
      document.body.append(replica);
    }
    replica.hidden = false;
    deliverNativeState();
  }
  mode = nextMode;
}

function waitForExhibit(message) {
  mode = undefined;
  removeReplica();
  clearPlayer(message);
}

function clearPlayer(message) {
  const previous = player;
  player = undefined;
  if (previous) {
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(previous.url);
  }
  video.hidden = true;
  play.hidden = true;
  status.textContent = message;
  status.hidden = false;
}

function playVideo() {
  const current = player;
  video.play().catch(error => {
    if (player !== current || error.name !== 'NotAllowedError') return;
    status.hidden = true;
    play.hidden = false;
  });
}
play.onclick = playVideo;
video.onplaying = () => {
  if (!player) return;
  status.hidden = play.hidden = true;
};
video.onpause = () => {
  if (player && video.paused && !document.hidden) {
    status.hidden = true;
    play.hidden = false;
  }
};
video.onerror = () => { if (player && video.error) socket?.close(); };

function startStream(peer, mime) {
  clearPlayer('展示映像を読み込んでいます…');
  const Source = [window.MediaSource, window.ManagedMediaSource].find(type => type?.isTypeSupported(mime));
  if (!Source) {
    status.textContent = 'このブラウザは展示映像の再生に対応していません。iPadOSとSafariを更新してください。';
    return;
  }
  const source = new Source();
  const current = { url: URL.createObjectURL(source), receive };
  player = current;
  let buffer, init, queuedBytes = 0;
  const fragments = [];

  function receive(data) {
    if (init === undefined) {
      init = data;
    } else {
      // During ManagedMediaSource's endstreaming interval, retain only the
      // newest keyframe fragment. Resume at the live edge on startstreaming.
      if (source.streaming === false) {
        fragments.length = 0;
        queuedBytes = 0;
      }
      queuedBytes += data.byteLength;
      if (fragments.length >= 12 || queuedBytes > 8 * 1024 * 1024) {
        peer.close();
        return;
      }
      fragments.push(data);
    }
    pump();
  }

  function pump() {
    if (player !== current || !buffer || buffer.updating || source.readyState !== 'open') return;
    try {
      const ranges = buffer.buffered;
      if (ranges.length) {
        const start = ranges.start(ranges.length - 1);
        const end = ranges.end(ranges.length - 1);
        // A late join receives original stream timestamps. Seek into the newest
        // buffered range, including after a decoder stall or a network gap.
        if (!video.seeking && (video.currentTime < start || end - video.currentTime > 1.5)) {
          video.currentTime = Math.max(start, end - 0.35);
        }
        if (end - ranges.start(0) > 12) {
          buffer.remove(0, end - 8);
          return;
        }
      }
      if (source.streaming === false) return;
      if (init) {
        buffer.appendBuffer(init);
        init = null;
      } else if (fragments.length) {
        const data = fragments.shift();
        queuedBytes -= data.byteLength;
        buffer.appendBuffer(data);
      }
    } catch {
      peer.close();
    }
  }

  source.addEventListener('sourceopen', () => {
    if (player !== current) return;
    try {
      buffer = source.addSourceBuffer(mime);
      buffer.addEventListener('updateend', pump);
      buffer.addEventListener('error', () => { if (player === current) peer.close(); });
      pump();
    } catch {
      peer.close();
    }
  }, { once: true });
  source.addEventListener('startstreaming', pump);
  video.hidden = false;
  video.src = current.url;
  playVideo();
}

function connect() {
  if (document.hidden || socket) return;
  const peer = new WebSocket('ws://' + location.host + (performanceView ? '/performance/subscribe' : '/ommf/subscribe'));
  peer.binaryType = 'arraybuffer';
  socket = peer;
  serverEpochOffset = undefined;
  let ping;
  const samples = [];
  function checkClock() {
    if (peer !== socket || peer.readyState !== WebSocket.OPEN) return;
    ping = { t: Date.now(), sent: performance.now() };
    peer.send(JSON.stringify({ type: 'ping', t: ping.t }));
  }
  peer.onopen = () => {
    if (peer !== socket) return;
    checkClock();
    pingTimer = setInterval(checkClock, 5000);
  };
  peer.onmessage = ({ data }) => {
    if (peer !== socket || peer.readyState !== WebSocket.OPEN) return;
    if (data === 'waiting') {
      waitForExhibit(performanceView ? 'Macの運転画面を待っています。' : 'PCで展示が始まるのを待っています。');
    } else if (typeof data === 'string') {
      const update = JSON.parse(data);
      if (update.type === 'pong' && ping && update.t === ping.t && Number.isFinite(update.now)) {
        const received = performance.now();
        const first = serverEpochOffset === undefined;
        samples.push({ rtt: received - ping.sent, offset: update.now - (received + ping.sent) / 2 });
        if (samples.length > 4) samples.shift();
        // Prefer the least delayed recent round trip. Use the monotonic clock
        // from here on, even if the iPad's own clock differs from the host.
        serverEpochOffset = samples.reduce((best, sample) => sample.rtt < best.rtt ? sample : best).offset;
        ping = undefined;
        if (first) deliverNativeState();
      } else if (update.type === 'state') {
        showState(update);
      } else if (update.type === 'stream' && mode === 'video') {
        startStream(peer, update.mime);
      }
    } else if (player) {
      player.receive(data);
    }
  };
  peer.onclose = () => {
    if (peer !== socket) return;
    clearInterval(pingTimer);
    socket = undefined;
    waitForExhibit('PCに再接続しています…');
    retry = setTimeout(connect, 600);
  };
}

function disconnect() {
  clearTimeout(retry);
  clearInterval(pingTimer);
  socket?.close();
  socket = undefined;
  waitForExhibit('PCに接続しています…');
}
document.addEventListener('visibilitychange', () => { if (document.hidden) disconnect(); else connect(); });
window.addEventListener('pagehide', disconnect);
window.addEventListener('pageshow', connect);
window.addEventListener('offline', disconnect);
window.addEventListener('online', connect);
connect();
