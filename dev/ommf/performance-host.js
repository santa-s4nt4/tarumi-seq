// The journey bridge publishes the same clock anchors used by the exhibit.
export function createPerformanceHost(onStatus) {
  let socket, retry, lastCourse, readSnapshot;
  const bridge = {
    role: 'host', course: [], publish,
    start(read) { readSnapshot = read; connect(); },
  };
  function connect() {
    if (!readSnapshot || socket) return;
    const peer = new WebSocket('ws://' + location.host + '/performance/publish');
    socket = peer;
    peer.onopen = () => {
      if (socket !== peer) return;
      lastCourse = undefined;
      publish(readSnapshot());
    };
    peer.onmessage = ({ data }) => onStatus(JSON.parse(data).message);
    peer.onclose = ({ code }) => {
      if (socket !== peer) return;
      socket = undefined;
      onStatus(code === 4009 ? '別のMac操作画面が使用中です' : 'iPad・キュー送信に再接続中');
      retry = setTimeout(connect, 1000);
    };
  }
  function publish(state) {
    if (socket?.readyState !== WebSocket.OPEN) return;
    const course = bridge.course !== lastCourse ? bridge.course : undefined;
    socket.send(JSON.stringify({ type: 'state', state, course }));
    lastCourse = bridge.course;
  }
  window.addEventListener('pagehide', () => { clearTimeout(retry); const peer = socket; socket = undefined; peer?.close(); });
  window.addEventListener('pageshow', connect);
  return bridge;
}
